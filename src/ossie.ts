// Bidirectional Apache Ossie / Open Semantic Interchange (OSI) converter
// (`@chdf/chdf/ossie`; ADR 0251).
//
// Zero runtime dependencies, zero `node:*` imports, zero Arrow/Flechette imports,
// and 100% pure synchronous (L10). Works identically in Node.js, Deno, Bun,
// Cloudflare Workers, and browsers.

import type {
  ChDtype,
  Measure,
  ModelDescription,
  NamedDimension,
  NamedMeasure,
  Roles,
  TableRelation,
  TableSemanticsOverlay,
} from "../spec/contracts.ts";
import { ident, illFormed, userName } from "./classify.ts";
import { fail } from "./errors.ts";
import { isPlainObject } from "./takes.ts";

// ---- Public Types ------------------------------------------------------------------------------

export type OssieLayout = "flat" | "v0.1";

export type OssieAggregation = "additive" | "semi_additive" | "non_additive" | "ratio" | "derived";

export interface OssieDialectExpression {
  readonly dialect: string;
  readonly expression: string;
}

export interface OssieExpression {
  readonly sql?: string;
  readonly dialects?: readonly OssieDialectExpression[];
}

export interface OssieAiContext {
  readonly instructions?: string;
  readonly synonyms?: readonly string[];
  readonly examples?: readonly string[];
}

export interface OssieDimensionMarker {
  readonly is_time?: boolean;
  readonly granularity?: string;
}

export interface OssieField {
  readonly name: string;
  readonly expression: OssieExpression;
  readonly datatype?: string;
  readonly description?: string;
  readonly label?: string;
  readonly dimension?: OssieDimensionMarker;
  readonly synonyms?: readonly string[];
  readonly ai_context?: OssieAiContext;
  readonly nonportable_extensions?: Readonly<Record<string, unknown>>;
}

export interface OssieMetric {
  readonly name: string;
  readonly expression: OssieExpression;
  readonly datatype?: string;
  readonly description?: string;
  readonly unit?: string;
  readonly label?: string;
  readonly aggregation?: OssieAggregation;
  readonly filters?: readonly string[];
  readonly numerator?: string;
  readonly denominator?: string;
  readonly scale?: number;
  readonly entity_key?: readonly string[];
  readonly currency?: string;
  readonly currency_column?: string;
  readonly unit_column?: string;
  readonly qualified_by?: readonly string[];
  readonly unit_multiplier?: number;
  readonly reason?: string;
  readonly ai_context?: OssieAiContext;
  readonly nonportable_extensions?: Readonly<Record<string, unknown>>;
}

export interface OssieDataset {
  readonly name: string;
  readonly source: string;
  readonly description?: string;
  readonly primary_key?: readonly string[];
  readonly unique_keys?: readonly (readonly string[])[];
  readonly fields: readonly OssieField[];
  readonly metrics?: readonly OssieMetric[];
  readonly ai_context?: OssieAiContext;
  readonly nonportable_extensions?: Readonly<Record<string, unknown>>;
}

export interface OssieRelationship {
  readonly name: string;
  readonly from: string;
  readonly to: string;
  readonly from_columns?: readonly string[];
  readonly to_columns?: readonly string[];
  readonly join_type?: "left" | "inner" | "asof";
  readonly cardinality?: "one_to_one" | "many_to_one" | "one_to_many" | "many_to_many";
  readonly description?: string;
  readonly nonportable_extensions?: Readonly<Record<string, unknown>>;
}

export interface OssieDocument {
  readonly version: string;
  readonly name?: string;
  readonly description?: string;
  readonly ai_context?: OssieAiContext;
  readonly datasets: readonly OssieDataset[];
  readonly relationships?: readonly OssieRelationship[];
  readonly metrics?: readonly OssieMetric[];
  readonly nonportable_extensions?: Readonly<Record<string, unknown>>;
}

export interface OssieEnvelope {
  readonly version: string;
  readonly semantic_model: readonly OssieDocument[];
  readonly nonportable_extensions?: Readonly<Record<string, unknown>>;
}

export type OssieInput = OssieDocument | OssieEnvelope;

export interface FromOssieOptions {
  /** Select a named model when importing a v0.1.x envelope containing multiple `semantic_model` entries. */
  readonly modelName?: string;
  /** Default database when a dataset `source` omits a database qualifier (defaults to `"default"`). */
  readonly defaultDatabase?: string;
  /** Preferred SQL dialect when choosing from `expression.dialects` (defaults to `"CLICKHOUSE"`). */
  readonly dialect?: string;
  /** Throw `E-CAPABILITY` on unsupported dialects, unparsed SQL expressions, or model-scoped metrics. */
  readonly strict?: boolean;
}

export interface ToOssieOptions {
  /** Model name written to the Ossie document. */
  readonly name?: string;
  /** Human-readable model description. */
  readonly description?: string;
  /** Optional AI agent instructions / synonyms / examples. */
  readonly aiContext?: OssieAiContext;
  /** Output format: flat v0.2.0-compatible root (default) or v0.1.1 `semantic_model[]` envelope. */
  readonly layout?: OssieLayout;
  /** Spec version string (defaults to `"0.2.0"` for `"flat"` and `"0.1.1"` for `"v0.1"`). */
  readonly version?: string;
  /** SQL dialect tag emitted alongside portable `sql` (defaults to `"CLICKHOUSE"`). */
  readonly dialect?: string;
  /** Include `nonportable_extensions.chdf` metadata for lossless round-tripping (default `true`). */
  readonly includeChdfExtensions?: boolean;
}

export interface OssieImportedField {
  readonly name: string;
  readonly expression: string;
  readonly datatype?: string;
  readonly chTypeText?: string;
  readonly description?: string;
  readonly label?: string;
  readonly isTime: boolean;
  readonly granularity?: string;
  readonly synonyms?: readonly string[];
  readonly aiContext?: OssieAiContext;
  readonly irExpr?: unknown;
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface OssieImportedMetric {
  readonly name: string;
  readonly expression: string;
  readonly kind: "base" | "derived";
  readonly aggregation?: OssieAggregation;
  readonly datatype?: string;
  readonly description?: string;
  readonly unit?: string;
  readonly label?: string;
  readonly filters?: readonly string[];
  readonly role?: Measure;
  readonly irExpr?: unknown;
  readonly deps?: readonly string[];
  readonly aiContext?: OssieAiContext;
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface OssieImportedDataset {
  readonly name: string;
  readonly source: string;
  readonly database: string;
  readonly table: string;
  readonly description?: string;
  readonly primaryKey: readonly string[];
  readonly uniqueKeys: readonly (readonly string[])[];
  readonly dimensions: readonly OssieImportedField[];
  readonly timeDimensions: readonly OssieImportedField[];
  readonly fields: readonly OssieImportedField[];
  readonly measures: readonly OssieImportedMetric[];
  readonly roles?: Roles;
  readonly aiContext?: OssieAiContext;
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface OssieImportedRelationship {
  readonly name: string;
  readonly from: string;
  readonly to: string;
  readonly fromColumns: readonly string[];
  readonly toColumns: readonly string[];
  readonly joinType: "left" | "inner" | "asof";
  readonly cardinality?: "one_to_one" | "many_to_one" | "one_to_many" | "many_to_many";
  readonly description?: string;
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface OssieImportResult {
  readonly version: string;
  readonly name?: string;
  readonly description?: string;
  readonly aiContext?: OssieAiContext;
  readonly datasets: readonly OssieImportedDataset[];
  readonly relationships: readonly OssieImportedRelationship[];
  readonly metrics: readonly OssieImportedMetric[];
  /** chdf semantic overlays ready for `createModel(catalog, result.overlay)` or `chdf pull`. */
  readonly overlay: readonly TableSemanticsOverlay[];
  readonly warnings: readonly string[];
  readonly extensions?: Readonly<Record<string, unknown>>;
}

/** Structural input accepted by `toOssie()`: a `SemanticModel`, `ModelDescription`, or `TableSemanticsOverlay[]`. */
export type OssieExportSource =
  | ModelDescription
  | readonly TableSemanticsOverlay[]
  | { readonly describe: () => ModelDescription; readonly toOverlay?: () => readonly TableSemanticsOverlay[] }
  | { readonly toOverlay: () => readonly TableSemanticsOverlay[] };

// ---- Helpers -----------------------------------------------------------------------------------

const F = Object.freeze;
const DEFAULT_DIALECT = "CLICKHOUSE";
const SUPPORTED_PORTABLE_DIALECTS = new Set(["CLICKHOUSE", "ANSI_SQL", "OSSIE_SQL_2026", "SQL", "TRINO", "DUCKDB", "POSTGRES", "SNOWFLAKE"]);
const AGG_KINDS = new Set<string>(["additive", "semi_additive", "non_additive", "ratio", "derived"]);
const CARDINALITIES = new Set<string>(["one_to_one", "many_to_one", "one_to_many", "many_to_many"]);
const JOIN_TYPES = new Set<string>(["left", "inner", "asof"]);
const SIMPLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || illFormed(value)) {
    fail("E-TYPE", `${label} must be a non-empty valid UTF-8 string.`);
  }
  return value;
}

function readOptionalText(obj: Record<string, unknown>, key: string, label: string): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || illFormed(v)) {
    fail("E-TYPE", `${label}.${key} must be a valid UTF-8 string.`);
  }
  return v;
}

function readOptionalStringList(obj: Record<string, unknown>, key: string, label: string): readonly string[] | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((item) => typeof item !== "string" || illFormed(item))) {
    fail("E-TYPE", `${label}.${key} must be an array of valid UTF-8 strings.`);
  }
  return F([...v]);
}

function readOptionalExtensions(obj: Record<string, unknown>, label: string): Readonly<Record<string, unknown>> | undefined {
  const ext = obj["nonportable_extensions"];
  if (ext === undefined) return undefined;
  if (!isPlainObject(ext)) {
    fail("E-TYPE", `${label}.nonportable_extensions must be a plain object.`);
  }
  return F({ ...ext });
}

function readAiContext(raw: unknown, label: string): OssieAiContext | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) fail("E-TYPE", `${label}.ai_context must be a plain object.`);
  const instructions = readOptionalText(raw, "instructions", `${label}.ai_context`);
  const synonyms = readOptionalStringList(raw, "synonyms", `${label}.ai_context`);
  const examples = readOptionalStringList(raw, "examples", `${label}.ai_context`);
  return F({
    ...(instructions !== undefined ? { instructions } : {}),
    ...(synonyms !== undefined ? { synonyms } : {}),
    ...(examples !== undefined ? { examples } : {}),
  });
}

function splitSource(source: string, defaultDatabase: string, label: string): { readonly database: string; readonly table: string } {
  const clean = assertText(source, label).trim();
  const parts = clean.split(".");
  if (parts.length === 1) {
    return { database: userName(defaultDatabase, "defaultDatabase"), table: userName(parts[0]!, label) };
  }
  if (parts.length === 2) {
    return { database: userName(parts[0]!, `${label} database`), table: userName(parts[1]!, `${label} table`) };
  }
  if (parts.length === 3) {
    // Support `catalog.database.table` by mapping last two segments to ClickHouse `database.table`.
    return { database: userName(parts[1]!, `${label} database`), table: userName(parts[2]!, `${label} table`) };
  }
  return fail("E-NAME", `${label} ${JSON.stringify(source)} must be "table", "database.table", or "catalog.database.table".`);
}

function chTypeToOssieDatatype(typeText: string | undefined, dtype?: ChDtype): string | undefined {
  if (dtype) {
    switch (dtype.kind) {
      case "nullable":
      case "lowCardinality":
        return chTypeToOssieDatatype(undefined, dtype.inner);
      case "bool":
        return "BOOL";
      case "int":
        return dtype.signed === false ? `UINT${dtype.bits}` : `INT${dtype.bits}`;
      case "float":
        return dtype.bits === 32 ? "FLOAT32" : "FLOAT64";
      case "decimal":
        return `DECIMAL(${dtype.precision}, ${dtype.scale})`;
      case "string":
      case "enum":
      case "uuid":
      case "ipv4":
      case "ipv6":
        return "STRING";
      case "date":
        return "DATE";
      case "datetime":
      case "datetime64":
        return "TIMESTAMP";
      case "array":
        return "ARRAY";
      case "map":
        return "MAP";
      case "json":
        return "JSON";
      case "geo":
        return dtype.geo.toUpperCase();
      default:
        break;
    }
  }
  if (!typeText) return undefined;
  let inner = typeText.trim();
  while (/^(?:Nullable|LowCardinality)\((.+)\)$/s.test(inner)) {
    inner = inner.replace(/^(?:Nullable|LowCardinality)\((.+)\)$/s, "$1").trim();
  }
  if (/^Bool$/i.test(inner)) return "BOOL";
  if (/^U?Int(?:8|16|32|64|128|256)$/i.test(inner)) return inner.toUpperCase();
  if (/^Float32$/i.test(inner)) return "FLOAT32";
  if (/^Float64$/i.test(inner)) return "FLOAT64";
  if (/^Decimal/i.test(inner)) return inner.toUpperCase();
  if (/^Date(?:32)?$/i.test(inner)) return "DATE";
  if (/^DateTime/i.test(inner)) return "TIMESTAMP";
  if (/^Array\(/i.test(inner)) return "ARRAY";
  if (/^Map\(/i.test(inner)) return "MAP";
  if (/^JSON/i.test(inner)) return "JSON";
  if (/^(?:String|FixedString|UUID|IPv4|IPv6|Enum)/i.test(inner)) return "STRING";
  return undefined;
}

function isTemporalType(typeText: string | undefined, dtype?: ChDtype): boolean {
  if (dtype) {
    if (dtype.kind === "nullable" || dtype.kind === "lowCardinality") return isTemporalType(undefined, dtype.inner);
    return dtype.kind === "date" || dtype.kind === "datetime" || dtype.kind === "datetime64";
  }
  if (!typeText) return false;
  return /(?:^|\()(?:Date|Date32|DateTime|DateTime64)\b/.test(typeText);
}

/** Serialize a chdf Measure role onto portable Ossie metric attributes. */
function measureRoleToOssie(role: Measure | undefined, kind: "base" | "derived" | undefined): Partial<OssieMetric> {
  if (kind === "derived") {
    return { aggregation: "derived" };
  }
  if (!role || role.kind === "none") return {};
  const shared = {
    ...(role.currencyColumn !== undefined ? { currency_column: role.currencyColumn } : {}),
    ...(role.unitColumn !== undefined ? { unit_column: role.unitColumn } : {}),
    ...(role.qualifiedBy !== undefined ? { qualified_by: F([...role.qualifiedBy]) } : {}),
    ...(role.unitMultiplier !== undefined ? { unit_multiplier: role.unitMultiplier } : {}),
  };
  switch (role.kind) {
    case "additive":
      return {
        aggregation: "additive",
        ...(role.unit !== undefined ? { unit: role.unit } : {}),
        ...(role.currency !== undefined ? { currency: role.currency } : {}),
        ...shared,
      };
    case "snapshot":
      return {
        aggregation: "semi_additive",
        entity_key: F([...role.entityKey]),
        ...(role.unit !== undefined ? { unit: role.unit } : {}),
        ...(role.currency !== undefined ? { currency: role.currency } : {}),
        ...shared,
      };
    case "ratio":
      return {
        aggregation: "ratio",
        numerator: role.numerator,
        denominator: role.denominator,
        ...(role.scale !== undefined ? { scale: role.scale } : {}),
        ...shared,
      };
    case "nonAdditive":
      return {
        aggregation: "non_additive",
        ...(role.reason !== undefined ? { reason: role.reason } : {}),
        ...(role.unit !== undefined ? { unit: role.unit } : {}),
        ...(role.currency !== undefined ? { currency: role.currency } : {}),
        ...shared,
      };
  }
}

/** Parse Ossie metric aggregation metadata back into a chdf Measure role. */
function ossieToMeasureRole(
  raw: Record<string, unknown>,
  aggregation: OssieAggregation | undefined,
  chdfExt: Record<string, unknown> | undefined,
  label: string,
): Measure | undefined {
  if (chdfExt && isPlainObject(chdfExt["role"])) {
    const extRole = chdfExt["role"] as Record<string, unknown>;
    if (extRole["kind"] === "additive" || extRole["kind"] === "ratio" || extRole["kind"] === "snapshot" || extRole["kind"] === "nonAdditive") {
      return F({ ...extRole }) as unknown as Measure;
    }
  }
  if (!aggregation || aggregation === "derived") return undefined;
  const unit = readOptionalText(raw, "unit", label);
  const currency = readOptionalText(raw, "currency", label);
  const currencyColumn = readOptionalText(raw, "currency_column", label);
  const unitColumn = readOptionalText(raw, "unit_column", label);
  const qualifiedBy = readOptionalStringList(raw, "qualified_by", label);
  const unitMultiplierRaw = raw["unit_multiplier"];
  if (unitMultiplierRaw !== undefined && (typeof unitMultiplierRaw !== "number" || !Number.isFinite(unitMultiplierRaw))) {
    fail("E-TYPE", `${label}.unit_multiplier must be a finite number.`);
  }
  const shared = {
    ...(currencyColumn !== undefined ? { currencyColumn } : {}),
    ...(unitColumn !== undefined ? { unitColumn } : {}),
    ...(qualifiedBy !== undefined ? { qualifiedBy } : {}),
    ...(unitMultiplierRaw !== undefined ? { unitMultiplier: unitMultiplierRaw } : {}),
  };
  if (aggregation === "additive") {
    return F({
      kind: "additive",
      ...(unit !== undefined ? { unit } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...shared,
    });
  }
  if (aggregation === "semi_additive") {
    const entityKey = readOptionalStringList(raw, "entity_key", label);
    if (!entityKey || entityKey.length === 0) {
      fail("E-TYPE", `${label} with aggregation "semi_additive" requires a non-empty entity_key array.`);
    }
    return F({
      kind: "snapshot",
      entityKey,
      ...(unit !== undefined ? { unit } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...shared,
    });
  }
  if (aggregation === "ratio") {
    const numerator = readOptionalText(raw, "numerator", label);
    const denominator = readOptionalText(raw, "denominator", label);
    if (!numerator || !denominator) {
      fail("E-TYPE", `${label} with aggregation "ratio" requires both numerator and denominator.`);
    }
    const scaleRaw = raw["scale"];
    if (scaleRaw !== undefined && (typeof scaleRaw !== "number" || !Number.isFinite(scaleRaw))) {
      fail("E-TYPE", `${label}.scale must be a finite number.`);
    }
    return F({
      kind: "ratio",
      numerator,
      denominator,
      ...(scaleRaw !== undefined ? { scale: scaleRaw } : {}),
      ...shared,
    });
  }
  if (aggregation === "non_additive") {
    const reason = readOptionalText(raw, "reason", label);
    return F({
      kind: "nonAdditive",
      ...(reason !== undefined ? { reason } : {}),
      ...(unit !== undefined ? { unit } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...shared,
    });
  }
  return undefined;
}

/** Render a chdf IR expression node into portable SQL text when representable. */
function irExprToSql(node: unknown): string | undefined {
  if (!isPlainObject(node)) return undefined;
  const kind = node["kind"];
  if (kind === "col" && typeof node["name"] === "string") {
    return node["name"];
  }
  if (kind === "lit") {
    if (node["value"] === null || node["value"] === undefined) return "NULL";
    if (typeof node["value"] === "boolean") return node["value"] ? "TRUE" : "FALSE";
    if (typeof node["value"] === "number" || typeof node["value"] === "bigint") return String(node["value"]);
    if (typeof node["value"] === "string") return `'${node["value"].replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
    return undefined;
  }
  if (kind === "agg" && typeof node["op"] === "string" && Array.isArray(node["args"])) {
    const op = node["op"].toUpperCase();
    const sqlOp =
      op === "MEAN" ? "AVG"
        : op === "NUNIQUE" ? "COUNT_DISTINCT"
          : op === "STD" ? "STDDEV"
            : op;
    const args = node["args"].map(irExprToSql);
    if (args.some((a) => a === undefined)) return undefined;
    const filterSql = node["where"] !== undefined ? irExprToSql(node["where"]) : undefined;
    const distinct = node["distinct"] === true;
    const base =
      sqlOp === "COUNT" && args.length === 0
        ? "COUNT(*)"
        : sqlOp === "COUNT_DISTINCT"
          ? `COUNT(DISTINCT ${args.join(", ")})`
          : `${sqlOp}(${distinct ? "DISTINCT " : ""}${args.join(", ")})`;
    return filterSql ? `${base} FILTER (WHERE ${filterSql})` : base;
  }
  if (kind === "bin" && typeof node["op"] === "string") {
    const opMap: Readonly<Record<string, string>> = {
      add: "+",
      sub: "-",
      mul: "*",
      div: "/",
      eq: "=",
      ne: "!=",
      lt: "<",
      le: "<=",
      gt: ">",
      ge: ">=",
      and: "AND",
      or: "OR",
    };
    const sqlOp = opMap[node["op"]];
    const left = irExprToSql(node["left"]);
    const right = irExprToSql(node["right"]);
    if (!sqlOp || !left || !right) return undefined;
    return `(${left} ${sqlOp} ${right})`;
  }
  if (kind === "un" && typeof node["op"] === "string") {
    const arg = irExprToSql(node["arg"]);
    if (!arg) return undefined;
    if (node["op"] === "neg") return `(-${arg})`;
    if (node["op"] === "not") return `(NOT ${arg})`;
  }
  return undefined;
}

/** Parse simple portable SQL expressions into validated chdf IR expression nodes. */
function parseSimpleSqlToIr(sqlText: string, isMeasure: boolean): unknown | undefined {
  const s = sqlText.trim();
  if (!isMeasure) {
    return SIMPLE_IDENT_RE.test(s) ? F({ kind: "col", name: s }) : undefined;
  }
  if (/^count\(\s*\*\s*\)$/i.test(s)) {
    return F({ kind: "agg", op: "count", args: F([]) });
  }
  const cdMatch = /^count\(\s*distinct\s+([A-Za-z_][A-Za-z0-9_]*)\s*\)$/i.exec(s);
  if (cdMatch) {
    return F({ kind: "agg", op: "nunique", args: F([F({ kind: "col", name: cdMatch[1]! })]) });
  }
  const uniqMatch = /^(?:uniq|uniqExact)\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/i.exec(s);
  if (uniqMatch) {
    return F({ kind: "agg", op: "nunique", args: F([F({ kind: "col", name: uniqMatch[1]! })]) });
  }
  const aggMatch = /^(sum|avg|mean|min|max|count)\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/i.exec(s);
  if (aggMatch) {
    const rawOp = aggMatch[1]!.toLowerCase();
    const op = rawOp === "avg" ? "mean" : rawOp;
    return F({ kind: "agg", op, args: F([F({ kind: "col", name: aggMatch[2]! })]) });
  }
  return undefined;
}

function selectExpression(
  raw: unknown,
  preferredDialect: string,
  strict: boolean,
  label: string,
  warnings: string[],
): string {
  if (!isPlainObject(raw)) {
    fail("E-TYPE", `${label}.expression must be an object with sql and/or dialects.`);
  }
  const sql = readOptionalText(raw, "sql", `${label}.expression`);
  const dialectsRaw = raw["dialects"];
  let dialects: OssieDialectExpression[] = [];
  if (dialectsRaw !== undefined) {
    if (!Array.isArray(dialectsRaw)) {
      fail("E-TYPE", `${label}.expression.dialects must be an array.`);
    }
    dialects = dialectsRaw.map((entry, idx) => {
      if (!isPlainObject(entry)) {
        fail("E-TYPE", `${label}.expression.dialects[${idx}] must be an object.`);
      }
      return {
        dialect: assertText(entry["dialect"], `${label}.expression.dialects[${idx}].dialect`),
        expression: assertText(entry["expression"], `${label}.expression.dialects[${idx}].expression`),
      };
    });
  }
  if (sql === undefined && dialects.length === 0) {
    fail("E-TYPE", `${label}.expression must provide sql or at least one entry in dialects.`);
  }
  const wanted = preferredDialect.toUpperCase();
  const exact = dialects.find((d) => d.dialect.toUpperCase() === wanted);
  if (exact) return exact.expression;
  if (sql !== undefined) return sql;
  const fallback = dialects.find((d) => SUPPORTED_PORTABLE_DIALECTS.has(d.dialect.toUpperCase()));
  if (fallback) {
    warnings.push(`${label}: using fallback dialect ${fallback.dialect} (no ${wanted} or portable sql found).`);
    return fallback.expression;
  }
  if (strict) {
    fail(
      "E-CAPABILITY",
      `${label} only defines unsupported dialect(s): ${dialects.map((d) => d.dialect).join(", ")}.`,
      { suggestion: `Add a portable top-level sql field or a ${wanted} dialect entry.` },
    );
  }
  warnings.push(`${label}: dialect ${dialects[0]!.dialect} is not verified for ClickHouse.`);
  return dialects[0]!.expression;
}

// ---- fromOssie() -------------------------------------------------------------------------------

function parseMetric(
  raw: unknown,
  preferredDialect: string,
  strict: boolean,
  label: string,
  warnings: string[],
): OssieImportedMetric {
  if (!isPlainObject(raw)) fail("E-TYPE", `${label} must be an object.`);
  const name = userName(raw["name"], label);
  const expression = selectExpression(raw["expression"], preferredDialect, strict, label, warnings);
  const datatype = readOptionalText(raw, "datatype", label);
  const description = readOptionalText(raw, "description", label);
  const unit = readOptionalText(raw, "unit", label);
  const labelText = readOptionalText(raw, "label", label);
  const filters = readOptionalStringList(raw, "filters", label);
  const aggRaw = readOptionalText(raw, "aggregation", label);
  if (aggRaw !== undefined && !AGG_KINDS.has(aggRaw)) {
    fail("E-CAPABILITY", `${label}.aggregation ${JSON.stringify(aggRaw)} is not supported.`, {
      suggestion: "Use one of: additive, semi_additive, non_additive, ratio, derived.",
    });
  }
  const aggregation = aggRaw as OssieAggregation | undefined;
  const aiContext = readAiContext(raw["ai_context"], label);
  const extensions = readOptionalExtensions(raw, label);
  const chdfExt = extensions && isPlainObject(extensions["chdf"]) ? (extensions["chdf"] as Record<string, unknown>) : undefined;
  const role = ossieToMeasureRole(raw, aggregation, chdfExt, label);
  const kind: "base" | "derived" =
    aggregation === "derived" || chdfExt?.["kind"] === "derived" ? "derived" : "base";
  const deps = chdfExt && Array.isArray(chdfExt["deps"]) ? F(chdfExt["deps"].filter((d): d is string => typeof d === "string")) : undefined;
  const irExpr = chdfExt?.["expr"] !== undefined ? chdfExt["expr"] : parseSimpleSqlToIr(expression, true);
  if (strict && irExpr === undefined) {
    fail("E-CAPABILITY", `${label} expression ${JSON.stringify(expression)} cannot be lowered to a chdf IR node in strict mode.`, {
      suggestion: "Provide nonportable_extensions.chdf.expr or use a standard SUM/AVG/MIN/MAX/COUNT aggregate expression.",
    });
  }
  return F({
    name,
    expression,
    kind,
    ...(aggregation !== undefined ? { aggregation } : {}),
    ...(datatype !== undefined ? { datatype } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(labelText !== undefined ? { label: labelText } : {}),
    ...(filters !== undefined ? { filters } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(irExpr !== undefined ? { irExpr } : {}),
    ...(deps !== undefined ? { deps } : {}),
    ...(aiContext !== undefined ? { aiContext } : {}),
    ...(extensions !== undefined ? { extensions } : {}),
  });
}

function resolveModelDocument(raw: unknown, modelName: string | undefined): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    fail("E-TYPE", "fromOssie() requires an Apache Ossie / OSI document object.");
  }
  if (Array.isArray(raw["semantic_model"])) {
    const models = raw["semantic_model"];
    if (models.length === 0) {
      fail("E-TYPE", "fromOssie() semantic_model array must contain at least one model.");
    }
    if (modelName !== undefined) {
      const match = models.find((m) => isPlainObject(m) && m["name"] === modelName);
      if (!match || !isPlainObject(match)) {
        const names = models
          .map((m) => (isPlainObject(m) && typeof m["name"] === "string" ? m["name"] : "<unnamed>"))
          .join(", ");
        fail("E-NAME", `fromOssie() could not find semantic_model ${JSON.stringify(modelName)}.`, {
          suggestion: `Available models: ${names}.`,
        });
      }
      return {
        ...(raw["version"] !== undefined && match["version"] === undefined ? { version: raw["version"] } : {}),
        ...match,
      };
    }
    if (models.length > 1) {
      const names = models
        .map((m) => (isPlainObject(m) && typeof m["name"] === "string" ? m["name"] : "<unnamed>"))
        .join(", ");
      fail("E-TYPE", `fromOssie() found ${models.length} semantic_model entries (${names}).`, {
        suggestion: "Pass options.modelName to choose which model to import.",
      });
    }
    const first = models[0];
    if (!isPlainObject(first)) {
      fail("E-TYPE", "fromOssie() semantic_model[0] must be a plain object.");
    }
    return {
      ...(raw["version"] !== undefined && first["version"] === undefined ? { version: raw["version"] } : {}),
      ...first,
    };
  }
  return raw;
}

/**
 * Import an Apache Ossie / Open Semantic Interchange (OSI) document (v0.1.x envelope or v0.2.0 flat layout)
 * into a validated, frozen structure containing chdf `TableSemanticsOverlay[]` (L10, zero runtime deps, ADR 0251).
 */
export function fromOssie(doc: unknown, options: FromOssieOptions = {}): OssieImportResult {
  if (!isPlainObject(options as unknown)) fail("E-TYPE", "fromOssie() options must be a plain object.");
  const defaultDatabase = options.defaultDatabase ?? "default";
  const preferredDialect = options.dialect ?? DEFAULT_DIALECT;
  const strict = options.strict === true;
  const warnings: string[] = [];

  const model = resolveModelDocument(doc, options.modelName);
  const version = model["version"] !== undefined ? assertText(model["version"], "ossie.version") : "0.2.0";
  if (!/^0\.[12]\./.test(version)) {
    fail("E-CAPABILITY", `Unsupported Apache Ossie / OSI version ${JSON.stringify(version)}.`, {
      suggestion: "Supported specification versions are 0.1.x and 0.2.x.",
    });
  }
  const name = readOptionalText(model, "name", "ossie");
  const description = readOptionalText(model, "description", "ossie");
  const aiContext = readAiContext(model["ai_context"], "ossie");
  const modelExtensions = readOptionalExtensions(model, "ossie");

  const rawDatasets = model["datasets"];
  if (!Array.isArray(rawDatasets) || rawDatasets.length === 0) {
    fail("E-TYPE", "fromOssie() requires a non-empty datasets array.");
  }

  const datasets: OssieImportedDataset[] = [];
  const datasetByName = new Map<string, OssieImportedDataset>();

  for (let i = 0; i < rawDatasets.length; i++) {
    const ds = rawDatasets[i];
    const dsLabel = `ossie.datasets[${i}]`;
    if (!isPlainObject(ds)) fail("E-TYPE", `${dsLabel} must be an object.`);
    const dsName = userName(ds["name"], dsLabel);
    if (datasetByName.has(dsName)) {
      fail("E-DUPCOL", `Duplicate Ossie dataset name ${JSON.stringify(dsName)}.`);
    }
    const source = assertText(ds["source"], `${dsLabel}.source`);
    const { database, table } = splitSource(source, defaultDatabase, `${dsLabel}.source`);
    const dsDesc = readOptionalText(ds, "description", dsLabel);
    const primaryKey = readOptionalStringList(ds, "primary_key", dsLabel) ?? F([]);
    const rawUniqueKeys = ds["unique_keys"];
    let uniqueKeys: readonly (readonly string[])[] = F([]);
    if (rawUniqueKeys !== undefined) {
      if (!Array.isArray(rawUniqueKeys)) fail("E-TYPE", `${dsLabel}.unique_keys must be an array of string arrays.`);
      uniqueKeys = F(
        rawUniqueKeys.map((uk, uIdx) => {
          if (!Array.isArray(uk) || uk.length === 0 || uk.some((k) => typeof k !== "string")) {
            fail("E-TYPE", `${dsLabel}.unique_keys[${uIdx}] must be a non-empty array of column names.`);
          }
          return F(uk.map((k) => userName(k, `${dsLabel}.unique_keys[${uIdx}]`)));
        }),
      );
    }
    const dsAiContext = readAiContext(ds["ai_context"], dsLabel);
    const dsExt = readOptionalExtensions(ds, dsLabel);
    const dsChdfExt = dsExt && isPlainObject(dsExt["chdf"]) ? (dsExt["chdf"] as Record<string, unknown>) : undefined;

    const rawFields = ds["fields"];
    if (!Array.isArray(rawFields)) fail("E-TYPE", `${dsLabel}.fields must be an array.`);
    const fields: OssieImportedField[] = [];
    const seenFields = new Set<string>();
    for (let j = 0; j < rawFields.length; j++) {
      const f = rawFields[j];
      const fLabel = `${dsLabel}.fields[${j}]`;
      if (!isPlainObject(f)) fail("E-TYPE", `${fLabel} must be an object.`);
      const fName = userName(f["name"], fLabel);
      if (seenFields.has(fName)) {
        fail("E-DUPCOL", `Duplicate field ${JSON.stringify(fName)} in dataset ${JSON.stringify(dsName)}.`);
      }
      seenFields.add(fName);
      const expr = selectExpression(f["expression"], preferredDialect, strict, fLabel, warnings);
      const datatype = readOptionalText(f, "datatype", fLabel);
      const fDesc = readOptionalText(f, "description", fLabel);
      const fLabelText = readOptionalText(f, "label", fLabel);
      const synonyms = readOptionalStringList(f, "synonyms", fLabel);
      const fAiContext = readAiContext(f["ai_context"], fLabel);
      const fExt = readOptionalExtensions(f, fLabel);
      const fChdfExt = fExt && isPlainObject(fExt["chdf"]) ? (fExt["chdf"] as Record<string, unknown>) : undefined;
      let isTime = false;
      let granularity: string | undefined;
      if (f["dimension"] !== undefined) {
        if (!isPlainObject(f["dimension"])) fail("E-TYPE", `${fLabel}.dimension must be a plain object.`);
        if (f["dimension"]["is_time"] !== undefined && typeof f["dimension"]["is_time"] !== "boolean") {
          fail("E-TYPE", `${fLabel}.dimension.is_time must be a boolean.`);
        }
        isTime = f["dimension"]["is_time"] === true;
        granularity = readOptionalText(f["dimension"], "granularity", `${fLabel}.dimension`);
      }
      const chTypeText = typeof fChdfExt?.["typeText"] === "string" ? fChdfExt["typeText"] : undefined;
      const irExpr = fChdfExt?.["expr"] !== undefined ? fChdfExt["expr"] : parseSimpleSqlToIr(expr, false);
      fields.push(
        F({
          name: fName,
          expression: expr,
          ...(datatype !== undefined ? { datatype } : {}),
          ...(chTypeText !== undefined ? { chTypeText } : {}),
          ...(fDesc !== undefined ? { description: fDesc } : {}),
          ...(fLabelText !== undefined ? { label: fLabelText } : {}),
          isTime,
          ...(granularity !== undefined ? { granularity } : {}),
          ...(synonyms !== undefined ? { synonyms } : {}),
          ...(fAiContext !== undefined ? { aiContext: fAiContext } : {}),
          ...(irExpr !== undefined ? { irExpr } : {}),
          ...(fExt !== undefined ? { extensions: fExt } : {}),
        }),
      );
    }

    const rawMetrics = ds["metrics"] ?? [];
    if (!Array.isArray(rawMetrics)) fail("E-TYPE", `${dsLabel}.metrics must be an array.`);
    const measures: OssieImportedMetric[] = [];
    const seenMetrics = new Set<string>();
    for (let j = 0; j < rawMetrics.length; j++) {
      const m = parseMetric(rawMetrics[j], preferredDialect, strict, `${dsLabel}.metrics[${j}]`, warnings);
      if (seenMetrics.has(m.name)) {
        fail("E-DUPCOL", `Duplicate metric ${JSON.stringify(m.name)} in dataset ${JSON.stringify(dsName)}.`);
      }
      seenMetrics.add(m.name);
      measures.push(m);
    }

    const timeDimensions = F(fields.filter((f) => f.isTime));
    const dimensions = F(fields.filter((f) => !f.isTime));
    const baseRoles = dsChdfExt && isPlainObject(dsChdfExt["roles"]) ? ({ ...dsChdfExt["roles"] } as Record<string, unknown>) : {};
    if (baseRoles["eventTime"] === undefined && timeDimensions.length === 1) {
      baseRoles["eventTime"] = timeDimensions[0]!.name;
    }
    const roles = Object.keys(baseRoles).length > 0 ? (F(baseRoles) as Roles) : undefined;

    const importedDs: OssieImportedDataset = F({
      name: dsName,
      source,
      database,
      table,
      ...(dsDesc !== undefined ? { description: dsDesc } : {}),
      primaryKey,
      uniqueKeys,
      dimensions,
      timeDimensions,
      fields: F(fields),
      measures: F(measures),
      ...(roles !== undefined ? { roles } : {}),
      ...(dsAiContext !== undefined ? { aiContext: dsAiContext } : {}),
      ...(dsExt !== undefined ? { extensions: dsExt } : {}),
    });
    datasets.push(importedDs);
    datasetByName.set(dsName, importedDs);
  }

  const rawRels = model["relationships"] ?? [];
  if (!Array.isArray(rawRels)) fail("E-TYPE", "ossie.relationships must be an array.");
  const relationships: OssieImportedRelationship[] = [];
  const relsByFrom = new Map<string, TableRelation[]>();
  const seenRels = new Set<string>();

  for (let i = 0; i < rawRels.length; i++) {
    const r = rawRels[i];
    const rLabel = `ossie.relationships[${i}]`;
    if (!isPlainObject(r)) fail("E-TYPE", `${rLabel} must be an object.`);
    const relName = userName(r["name"], rLabel);
    if (seenRels.has(relName)) fail("E-DUPCOL", `Duplicate Ossie relationship ${JSON.stringify(relName)}.`);
    seenRels.add(relName);
    const from = userName(r["from"], `${rLabel}.from`);
    const to = userName(r["to"], `${rLabel}.to`);
    const fromDs = datasetByName.get(from);
    const toDs = datasetByName.get(to);
    if (!fromDs) fail("E-NAME", `${rLabel}.from references unknown dataset ${JSON.stringify(from)}.`);
    if (!toDs) fail("E-NAME", `${rLabel}.to references unknown dataset ${JSON.stringify(to)}.`);
    const fromColumns = readOptionalStringList(r, "from_columns", rLabel) ?? F([]);
    const toColumns = readOptionalStringList(r, "to_columns", rLabel) ?? F([]);
    if (fromColumns.length !== toColumns.length) {
      fail("E-TYPE", `${rLabel} from_columns (${fromColumns.length}) and to_columns (${toColumns.length}) must have the same length.`);
    }
    const jtRaw = readOptionalText(r, "join_type", rLabel) ?? "left";
    if (!JOIN_TYPES.has(jtRaw)) {
      fail("E-CAPABILITY", `${rLabel}.join_type ${JSON.stringify(jtRaw)} is not supported.`);
    }
    const joinType = jtRaw as "left" | "inner" | "asof";
    const cardRaw = readOptionalText(r, "cardinality", rLabel);
    if (cardRaw !== undefined && !CARDINALITIES.has(cardRaw)) {
      fail("E-CAPABILITY", `${rLabel}.cardinality ${JSON.stringify(cardRaw)} is not supported.`);
    }
    const cardinality = cardRaw as OssieImportedRelationship["cardinality"];
    const rDesc = readOptionalText(r, "description", rLabel);
    const rExt = readOptionalExtensions(r, rLabel);
    const rChdfExt = rExt && isPlainObject(rExt["chdf"]) ? (rExt["chdf"] as Record<string, unknown>) : undefined;

    relationships.push(
      F({
        name: relName,
        from,
        to,
        fromColumns,
        toColumns,
        joinType,
        ...(cardinality !== undefined ? { cardinality } : {}),
        ...(rDesc !== undefined ? { description: rDesc } : {}),
        ...(rExt !== undefined ? { extensions: rExt } : {}),
      }),
    );

    const list = relsByFrom.get(from) ?? [];
    if (rChdfExt && isPlainObject(rChdfExt["relation"])) {
      list.push(F({ ...rChdfExt["relation"] }) as unknown as TableRelation);
    } else if (joinType === "asof" && fromColumns.length > 0) {
      const pairs = fromColumns.map((col, idx) => F([col, toColumns[idx]!] as const));
      const timePair = pairs.at(-1)!;
      list.push(
        F({
          kind: "asof",
          name: relName,
          to: F({ database: toDs.database, table: toDs.table }),
          ...(pairs.length > 1 ? { on: F(pairs.slice(0, -1)) } : {}),
          time: timePair,
          how: "left",
        }),
      );
    } else if (fromColumns.length > 0) {
      const expect: "1:1" | "m:1" = cardinality === "one_to_one" ? "1:1" : "m:1";
      list.push(
        F({
          kind: "equi",
          name: relName,
          to: F({ database: toDs.database, table: toDs.table }),
          on: F(fromColumns.map((col, idx) => F([col, toColumns[idx]!] as const))),
          expect,
          how: joinType === "inner" ? "inner" : "left",
        }),
      );
    }
    relsByFrom.set(from, list);
  }

  const rawModelMetrics = model["metrics"] ?? [];
  if (!Array.isArray(rawModelMetrics)) fail("E-TYPE", "ossie.metrics must be an array.");
  if (strict && rawModelMetrics.length > 0) {
    fail("E-CAPABILITY", "fromOssie() does not map model-scoped cross-dataset metrics into single-table overlays in strict mode.", {
      suggestion: "Attach metrics to individual datasets or pass strict: false to retain them in result.metrics.",
    });
  }
  const metrics = F(
    rawModelMetrics.map((m, idx) => parseMetric(m, preferredDialect, strict, `ossie.metrics[${idx}]`, warnings)),
  );
  if (metrics.length > 0) {
    warnings.push(`${metrics.length} model-scoped metric(s) retained in result.metrics (not assigned to a single dataset overlay).`);
  }

  const overlay: TableSemanticsOverlay[] = datasets.map((ds) => {
    const namedMeasures: NamedMeasure[] = [];
    for (const m of ds.measures) {
      if (m.irExpr === undefined) {
        warnings.push(`${ds.name}.${m.name}: omitted from overlay (no portable IR expression).`);
        continue;
      }
      namedMeasures.push(
        F({
          name: m.name,
          expr: m.irExpr,
          kind: m.kind,
          ...(m.deps !== undefined ? { deps: m.deps } : {}),
          ...(m.description !== undefined ? { description: m.description } : {}),
          ...(m.unit !== undefined ? { unit: m.unit } : {}),
          ...(m.role !== undefined ? { role: m.role } : {}),
        }),
      );
    }
    const namedDimensions: NamedDimension[] = [];
    for (const f of ds.fields) {
      if (f.irExpr === undefined) continue;
      namedDimensions.push(
        F({
          name: f.name,
          expr: f.irExpr,
          ...(f.description !== undefined ? { description: f.description } : {}),
        }),
      );
    }
    const rels = relsByFrom.get(ds.name) ?? [];
    const uniqueEntries: (readonly string[])[] = [...ds.uniqueKeys];
    if (ds.primaryKey.length > 0 && !uniqueEntries.some((u) => u.join("\0") === ds.primaryKey.join("\0"))) {
      uniqueEntries.unshift(ds.primaryKey);
    }
    return F({
      database: ds.database,
      table: ds.table,
      ...(namedMeasures.length > 0 ? { measures: F(namedMeasures) } : {}),
      ...(namedDimensions.length > 0 ? { dimensions: F(namedDimensions) } : {}),
      ...(rels.length > 0 ? { relations: F(rels) } : {}),
      ...(uniqueEntries.length > 0 ? { unique: F(uniqueEntries) } : {}),
      ...(ds.roles !== undefined ? { roles: ds.roles } : {}),
    });
  });

  return F({
    version,
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(aiContext !== undefined ? { aiContext } : {}),
    datasets: F(datasets),
    relationships: F(relationships),
    metrics,
    overlay: F(overlay),
    warnings: F(warnings),
    ...(modelExtensions !== undefined ? { extensions: modelExtensions } : {}),
  });
}

// ---- toOssie() ---------------------------------------------------------------------------------

function isModelDescription(value: unknown): value is ModelDescription {
  return isPlainObject(value) && Array.isArray(value["tables"]);
}

function isOverlayList(value: unknown): value is readonly TableSemanticsOverlay[] {
  return Array.isArray(value);
}

/**
 * Export a chdf `SemanticModel`, `ModelDescription`, or `TableSemanticsOverlay[]` into an
 * Apache Ossie / Open Semantic Interchange (OSI) document (L10, zero runtime deps, ADR 0251).
 */
export function toOssie(model: OssieExportSource, options: ToOssieOptions = {}): OssieDocument | OssieEnvelope {
  if (!isPlainObject(options as unknown)) fail("E-TYPE", "toOssie() options must be a plain object.");
  const layout: OssieLayout = options.layout ?? "flat";
  if (layout !== "flat" && layout !== "v0.1") {
    fail("E-CAPABILITY", `toOssie() unsupported layout ${JSON.stringify(layout)}.`, {
      suggestion: "Use \"flat\" (default, v0.2.0) or \"v0.1\" (semantic_model[] envelope).",
    });
  }
  const version = options.version ?? (layout === "v0.1" ? "0.1.1" : "0.2.0");
  const dialect = options.dialect ?? DEFAULT_DIALECT;
  const includeExt = options.includeChdfExtensions !== false;

  let desc: ModelDescription | undefined;
  let overlays: readonly TableSemanticsOverlay[] | undefined;

  if (isOverlayList(model)) {
    overlays = model;
  } else if (isPlainObject(model) && typeof (model as { describe?: unknown }).describe === "function") {
    desc = (model as { describe: () => ModelDescription }).describe();
    if (typeof (model as { toOverlay?: unknown }).toOverlay === "function") {
      overlays = (model as { toOverlay: () => readonly TableSemanticsOverlay[] }).toOverlay();
    }
  } else if (isPlainObject(model) && typeof (model as { toOverlay?: unknown }).toOverlay === "function") {
    overlays = (model as { toOverlay: () => readonly TableSemanticsOverlay[] }).toOverlay();
  } else if (isModelDescription(model)) {
    desc = model;
  } else {
    fail("E-TYPE", "toOssie() requires a SemanticModel, ModelDescription, or TableSemanticsOverlay[].");
  }

  const overlayByKey = new Map<string, TableSemanticsOverlay>();
  for (const ov of overlays ?? []) {
    if (!isPlainObject(ov) || typeof ov.database !== "string" || typeof ov.table !== "string") {
      fail("E-TYPE", "toOssie() overlay entries must be objects with string database and table.");
    }
    overlayByKey.set(`${ov.database}.${ov.table}`, ov);
  }

  const tableKeys: { readonly database: string; readonly table: string }[] = [];
  const seenKeys = new Set<string>();
  const descByKey = new Map<string, ModelDescription["tables"][number]>();
  for (const tbl of desc?.tables ?? []) {
    const key = `${tbl.database}.${tbl.table}`;
    descByKey.set(key, tbl);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      tableKeys.push({ database: tbl.database, table: tbl.table });
    }
  }
  for (const ov of overlays ?? []) {
    const key = `${ov.database}.${ov.table}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      tableKeys.push({ database: ov.database, table: ov.table });
    }
  }
  if (tableKeys.length === 0) {
    fail("E-TYPE", "toOssie() requires at least one table or dataset.");
  }

  const tableNameCount = new Map<string, number>();
  for (const tk of tableKeys) {
    tableNameCount.set(tk.table, (tableNameCount.get(tk.table) ?? 0) + 1);
  }
  const datasetNameFor = (database: string, table: string): string =>
    (tableNameCount.get(table) ?? 0) > 1 ? `${database}_${table}` : table;

  const datasets: OssieDataset[] = [];
  const relationships: OssieRelationship[] = [];

  for (const { database, table } of tableKeys) {
    const key = `${database}.${table}`;
    const td = descByKey.get(key);
    const ov = overlayByKey.get(key);
    const dsName = ident(datasetNameFor(database, table));
    const roles = td?.roles ?? ov?.roles;
    const eventTimeCol = roles?.eventTime;

    const colMetaByName = new Map((td?.columnMeta ?? []).map((c) => [c.name, c]));
    const ovDimByName = new Map((ov?.dimensions ?? []).map((d) => [d.name, d]));
    const ovMeasByName = new Map((ov?.measures ?? []).map((m) => [m.name, m]));

    const fields: OssieField[] = [];
    const seenFields = new Set<string>();
    const pushField = (
      fName: string,
      opts: {
        readonly exprSql: string;
        readonly typeText?: string;
        readonly dtype?: ChDtype;
        readonly description?: string;
        readonly irExpr?: unknown;
      },
    ): void => {
      if (seenFields.has(fName)) return;
      seenFields.add(fName);
      const datatype = chTypeToOssieDatatype(opts.typeText, opts.dtype);
      const isTime = fName === eventTimeCol || isTemporalType(opts.typeText, opts.dtype);
      const chdfExt = includeExt && (opts.typeText || opts.irExpr !== undefined)
        ? F({
            ...(opts.typeText ? { typeText: opts.typeText } : {}),
            ...(opts.irExpr !== undefined ? { expr: opts.irExpr } : {}),
          })
        : undefined;
      fields.push(
        F({
          name: fName,
          expression: F({
            sql: opts.exprSql,
            dialects: F([F({ dialect, expression: opts.exprSql })]),
          }),
          ...(datatype !== undefined ? { datatype } : {}),
          ...(opts.description !== undefined ? { description: opts.description } : {}),
          ...(isTime ? { dimension: F({ is_time: true }) } : {}),
          ...(chdfExt ? { nonportable_extensions: F({ chdf: chdfExt }) } : {}),
        }),
      );
    };

    for (const d of td?.dimensions ?? []) {
      const ovDim = ovDimByName.get(d.name);
      const exprSql = irExprToSql(ovDim?.expr) ?? d.name;
      pushField(d.name, {
        exprSql,
        typeText: d.typeText,
        dtype: d.dtype,
        description: d.description ?? ovDim?.description,
        irExpr: ovDim?.expr,
      });
    }
    for (const d of ov?.dimensions ?? []) {
      const exprSql = irExprToSql(d.expr) ?? d.name;
      pushField(d.name, {
        exprSql,
        description: d.description,
        irExpr: d.expr,
      });
    }
    for (const colName of td?.columns ?? []) {
      const meta = colMetaByName.get(colName);
      pushField(colName, {
        exprSql: colName,
        typeText: meta?.typeText,
        dtype: meta?.dtype,
        description: meta?.comment,
      });
    }

    const metrics: OssieMetric[] = [];
    const seenMetrics = new Set<string>();
    const pushMetric = (
      mName: string,
      opts: {
        readonly kind?: "base" | "derived";
        readonly typeText?: string;
        readonly dtype?: ChDtype;
        readonly description?: string;
        readonly unit?: string;
        readonly role?: Measure;
        readonly irExpr?: unknown;
        readonly deps?: readonly string[];
      },
    ): void => {
      if (seenMetrics.has(mName)) return;
      seenMetrics.add(mName);
      const exprSql = irExprToSql(opts.irExpr) ?? mName;
      const datatype = chTypeToOssieDatatype(opts.typeText, opts.dtype);
      const roleFields = measureRoleToOssie(opts.role, opts.kind);
      const chdfExt = includeExt
        ? F({
            ...(opts.kind ? { kind: opts.kind } : {}),
            ...(opts.typeText ? { typeText: opts.typeText } : {}),
            ...(opts.role ? { role: opts.role } : {}),
            ...(opts.irExpr !== undefined ? { expr: opts.irExpr } : {}),
            ...(opts.deps !== undefined ? { deps: opts.deps } : {}),
          })
        : undefined;
      metrics.push(
        F({
          name: mName,
          expression: F({
            sql: exprSql,
            dialects: F([F({ dialect, expression: exprSql })]),
          }),
          ...(datatype !== undefined ? { datatype } : {}),
          ...(opts.description !== undefined ? { description: opts.description } : {}),
          ...(opts.unit !== undefined ? { unit: opts.unit } : {}),
          ...roleFields,
          ...(chdfExt && Object.keys(chdfExt).length > 0 ? { nonportable_extensions: F({ chdf: chdfExt }) } : {}),
        }),
      );
    };

    for (const m of td?.measures ?? []) {
      const ovMeas = ovMeasByName.get(m.name);
      pushMetric(m.name, {
        kind: m.kind ?? ovMeas?.kind,
        typeText: m.typeText,
        dtype: m.dtype,
        description: m.description ?? ovMeas?.description,
        unit: m.unit ?? ovMeas?.unit,
        role: m.role ?? ovMeas?.role,
        irExpr: ovMeas?.expr,
        deps: ovMeas?.deps,
      });
    }
    for (const m of ov?.measures ?? []) {
      pushMetric(m.name, {
        kind: m.kind,
        description: m.description,
        unit: m.unit,
        role: m.role,
        irExpr: m.expr,
        deps: m.deps,
      });
    }

    const uniqueKeys = ov?.unique ? F(ov.unique.map((u) => F([...u]))) : undefined;
    const primaryKey = uniqueKeys && uniqueKeys.length > 0
      ? uniqueKeys[0]
      : roles?.entityKeys && roles.entityKeys.length > 0
        ? F([...roles.entityKeys])
        : undefined;

    const dsChdfExt = includeExt
      ? F({
          database,
          table,
          ...(roles && Object.keys(roles).length > 0 ? { roles } : {}),
          ...(td?.isView ? { isView: true } : {}),
          ...(td?.viewKind ? { viewKind: td.viewKind } : {}),
        })
      : undefined;

    datasets.push(
      F({
        name: dsName,
        source: key,
        ...(primaryKey ? { primary_key: primaryKey } : {}),
        ...(uniqueKeys && uniqueKeys.length > 0 ? { unique_keys: uniqueKeys } : {}),
        fields: F(fields),
        ...(metrics.length > 0 ? { metrics: F(metrics) } : {}),
        ...(dsChdfExt ? { nonportable_extensions: F({ chdf: dsChdfExt }) } : {}),
      }),
    );

    const ovRelByName = new Map((ov?.relations ?? []).map((r) => [r.name, r]));
    for (const r of ov?.relations ?? []) {
      const targetDb = r.to.database ?? database;
      const targetName = ident(datasetNameFor(targetDb, r.to.table));
      const fromCols: string[] = [];
      const toCols: string[] = [];
      for (const [l, ri] of r.on ?? []) {
        fromCols.push(l);
        toCols.push(ri);
      }
      if (r.kind === "asof") {
        fromCols.push(r.time[0]);
        toCols.push(r.time[1]);
      }
      relationships.push(
        F({
          name: r.name,
          from: dsName,
          to: targetName,
          ...(fromCols.length > 0 ? { from_columns: F(fromCols), to_columns: F(toCols) } : {}),
          join_type: r.kind === "asof" ? "asof" : (r.how ?? "left"),
          ...(r.kind !== "asof" ? { cardinality: r.expect === "1:1" ? "one_to_one" : "many_to_one" } : {}),
          ...(includeExt ? { nonportable_extensions: F({ chdf: F({ relation: r }) }) } : {}),
        }),
      );
    }
    for (const r of td?.relations ?? []) {
      if (ovRelByName.has(r.name)) continue;
      const dot = r.to.indexOf(".");
      const targetDb = dot >= 0 ? r.to.slice(0, dot) : database;
      const targetTbl = dot >= 0 ? r.to.slice(dot + 1) : r.to;
      relationships.push(
        F({
          name: r.name,
          from: dsName,
          to: ident(datasetNameFor(targetDb, targetTbl)),
          join_type: r.kind === "asof" ? "asof" : "left",
          ...(r.kind !== "asof" && r.expect ? { cardinality: r.expect === "1:1" ? "one_to_one" : "many_to_one" } : {}),
        }),
      );
    }
  }

  const doc: OssieDocument = F({
    version,
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(options.aiContext !== undefined ? { ai_context: F({ ...options.aiContext }) } : {}),
    datasets: F(datasets),
    ...(relationships.length > 0 ? { relationships: F(relationships) } : {}),
  });

  if (layout === "v0.1") {
    return F({
      version,
      semantic_model: F([doc]),
    });
  }
  return doc;
}
