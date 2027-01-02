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
import { loadExpr, readRoles } from "./load.ts";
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
      case "simpleAggregateFunction":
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
      case "tuple":
        return "STRUCT";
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
  if (/^H3Index$/i.test(inner)) return "UINT64";
  if (/^U?Int(?:8|16|32|64|128|256)$/i.test(inner)) return inner.toUpperCase();
  if (/^Float32$/i.test(inner)) return "FLOAT32";
  if (/^Float64$/i.test(inner)) return "FLOAT64";
  if (/^Decimal/i.test(inner)) return inner.toUpperCase();
  if (/^Date(?:32)?$/i.test(inner)) return "DATE";
  if (/^DateTime/i.test(inner)) return "TIMESTAMP";
  if (/^Array\(/i.test(inner)) return "ARRAY";
  if (/^Map\(/i.test(inner)) return "MAP";
  if (/^Tuple\(/i.test(inner)) return "STRUCT";
  if (/^JSON/i.test(inner)) return "JSON";
  if (/^(?:Point|Ring|LineString|MultiPoint|MultiLineString|Polygon|MultiPolygon|Geometry)$/i.test(inner)) {
    return inner.toUpperCase();
  }
  if (/^(?:String|FixedString|UUID|IPv4|IPv6|Enum)/i.test(inner)) return "STRING";
  return undefined;
}

function isTemporalType(typeText: string | undefined, dtype?: ChDtype): boolean {
  if (dtype) {
    if (dtype.kind === "nullable" || dtype.kind === "lowCardinality" || dtype.kind === "simpleAggregateFunction") {
      return isTemporalType(undefined, dtype.inner);
    }
    return dtype.kind === "date" || dtype.kind === "datetime" || dtype.kind === "datetime64";
  }
  if (!typeText) return false;
  return /(?:^|\()(?:Date|Date32|DateTime|DateTime64)\b/.test(typeText);
}

const FORBIDDEN_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
const MEASURE_SHARED_KEYS = /* @__PURE__ */ new Set(["currencyColumn", "unitColumn", "qualifiedBy", "unitMultiplier"]);
const MEASURE_ALLOWED_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  additive: new Set(["kind", "unit", "currency", ...MEASURE_SHARED_KEYS]),
  snapshot: new Set(["kind", "entityKey", "unit", "currency", ...MEASURE_SHARED_KEYS]),
  ratio: new Set(["kind", "numerator", "denominator", "scale", ...MEASURE_SHARED_KEYS]),
  nonAdditive: new Set(["kind", "reason", "unit", "currency", ...MEASURE_SHARED_KEYS]),
  none: new Set(["kind"]),
};

function checkClosedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k) || !allowed.has(k)) {
      fail("E-IR", `${label} contains unexpected property ${JSON.stringify(k)}.`);
    }
  }
}

/** Strictly validate an untrusted `nonportable_extensions.chdf.role` Measure payload (L11). */
function validateChdfMeasureRole(extRole: Record<string, unknown>, label: string): Measure {
  const kind = extRole["kind"];
  if (typeof kind !== "string" || !Object.hasOwn(MEASURE_ALLOWED_KEYS, kind)) {
    fail("E-IR", `${label} chdf.role.kind must be additive, ratio, snapshot, nonAdditive, or none.`);
  }
  checkClosedKeys(extRole, MEASURE_ALLOWED_KEYS[kind]!, `${label} chdf.role`);
  if (kind === "none") return F({ kind: "none" });
  const currencyColumn = readOptionalText(extRole, "currencyColumn", `${label} chdf.role`);
  if (currencyColumn !== undefined) ident(currencyColumn);
  const unitColumn = readOptionalText(extRole, "unitColumn", `${label} chdf.role`);
  if (unitColumn !== undefined) ident(unitColumn);
  const qualifiedBy = readOptionalStringList(extRole, "qualifiedBy", `${label} chdf.role`);
  if (qualifiedBy !== undefined) for (const q of qualifiedBy) ident(q);
  const unitMultiplierRaw = extRole["unitMultiplier"];
  if (unitMultiplierRaw !== undefined && (typeof unitMultiplierRaw !== "number" || !Number.isFinite(unitMultiplierRaw) || unitMultiplierRaw <= 0)) {
    fail("E-IR", `${label} chdf.role.unitMultiplier must be a positive finite number.`);
  }
  const shared = {
    ...(currencyColumn !== undefined ? { currencyColumn } : {}),
    ...(unitColumn !== undefined ? { unitColumn } : {}),
    ...(qualifiedBy !== undefined ? { qualifiedBy } : {}),
    ...(unitMultiplierRaw !== undefined ? { unitMultiplier: unitMultiplierRaw } : {}),
  };
  if (kind === "ratio") {
    const numerator = ident(assertText(extRole["numerator"], `${label} chdf.role.numerator`));
    const denominator = ident(assertText(extRole["denominator"], `${label} chdf.role.denominator`));
    const scaleRaw = extRole["scale"];
    if (scaleRaw !== undefined && (typeof scaleRaw !== "number" || !Number.isFinite(scaleRaw))) {
      fail("E-IR", `${label} chdf.role.scale must be a finite number.`);
    }
    return F({
      kind: "ratio",
      numerator,
      denominator,
      ...(scaleRaw !== undefined ? { scale: scaleRaw } : {}),
      ...shared,
    });
  }
  const unit = readOptionalText(extRole, "unit", `${label} chdf.role`);
  const currency = readOptionalText(extRole, "currency", `${label} chdf.role`);
  if (kind === "additive") {
    return F({
      kind: "additive",
      ...(unit !== undefined ? { unit } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...shared,
    });
  }
  if (kind === "snapshot") {
    const entityKey = readOptionalStringList(extRole, "entityKey", `${label} chdf.role`);
    if (!entityKey || entityKey.length === 0) {
      fail("E-IR", `${label} chdf.role snapshot requires a non-empty entityKey array.`);
    }
    for (const k of entityKey) ident(k);
    return F({
      kind: "snapshot",
      entityKey,
      ...(unit !== undefined ? { unit } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...shared,
    });
  }
  const reason = readOptionalText(extRole, "reason", `${label} chdf.role`);
  return F({
    kind: "nonAdditive",
    ...(reason !== undefined ? { reason } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(currency !== undefined ? { currency } : {}),
    ...shared,
  });
}

const EQUI_REL_KEYS = /* @__PURE__ */ new Set(["kind", "name", "to", "on", "expect", "cardinality", "how"]);
const ASOF_REL_KEYS = /* @__PURE__ */ new Set(["kind", "name", "to", "on", "time", "direction", "tolerance", "allowExact", "how", "tieBreak", "recordedAt"]);
const REL_TO_KEYS = /* @__PURE__ */ new Set(["database", "table"]);
const FIXED_DUR_KEYS = /* @__PURE__ */ new Set(["kind", "ns"]);
const RECORDED_AT_KEYS = /* @__PURE__ */ new Set(["left", "right", "cutoff", "allowExact"]);

/** Strictly validate an untrusted `nonportable_extensions.chdf.relation` payload (L11). */
function validateChdfRelation(rawRel: unknown, label: string): TableRelation {
  if (!isPlainObject(rawRel)) fail("E-IR", `${label} chdf.relation must be a plain object.`);
  const kind = rawRel["kind"];
  if (kind !== undefined && kind !== "equi" && kind !== "asof") {
    fail("E-IR", `${label} chdf.relation.kind must be "equi" or "asof".`);
  }
  const isAsof = kind === "asof";
  checkClosedKeys(rawRel, isAsof ? ASOF_REL_KEYS : EQUI_REL_KEYS, `${label} chdf.relation`);
  const relName = userName(rawRel["name"], `${label} chdf.relation.name`);
  const rawTo = rawRel["to"];
  if (!isPlainObject(rawTo)) fail("E-IR", `${label} chdf.relation.to must be a plain object.`);
  checkClosedKeys(rawTo, REL_TO_KEYS, `${label} chdf.relation.to`);
  const toTable = ident(assertText(rawTo["table"], `${label} chdf.relation.to.table`));
  const toDatabase = rawTo["database"] !== undefined ? ident(assertText(rawTo["database"], `${label} chdf.relation.to.database`)) : undefined;
  const to = F({ ...(toDatabase !== undefined ? { database: toDatabase } : {}), table: toTable });

  const howRaw = rawRel["how"];
  if (howRaw !== undefined && howRaw !== "left" && howRaw !== "inner") {
    fail("E-IR", `${label} chdf.relation.how must be "left" or "inner".`);
  }
  const how = howRaw as "left" | "inner" | undefined;

  const parseOnPairs = (rawOn: unknown, required: boolean): readonly (readonly [string, string])[] | undefined => {
    if (rawOn === undefined) {
      if (required) fail("E-IR", `${label} chdf.relation.on is required.`);
      return undefined;
    }
    if (!Array.isArray(rawOn) || (required && rawOn.length === 0)) {
      fail("E-IR", `${label} chdf.relation.on must be a${required ? " non-empty" : ""} array of [left, right] pairs.`);
    }
    return F(
      rawOn.map((pair, idx) => {
        if (!Array.isArray(pair) || pair.length !== 2) {
          fail("E-IR", `${label} chdf.relation.on[${idx}] must be a [left, right] string pair.`);
        }
        return F([
          ident(assertText(pair[0], `${label} chdf.relation.on[${idx}][0]`)),
          ident(assertText(pair[1], `${label} chdf.relation.on[${idx}][1]`)),
        ] as const);
      }),
    );
  };

  if (isAsof) {
    const rawTime = rawRel["time"];
    if (!Array.isArray(rawTime) || rawTime.length !== 2) {
      fail("E-IR", `${label} chdf.relation.time must be a [left, right] string pair.`);
    }
    const time = F([
      ident(assertText(rawTime[0], `${label} chdf.relation.time[0]`)),
      ident(assertText(rawTime[1], `${label} chdf.relation.time[1]`)),
    ] as const);
    const on = parseOnPairs(rawRel["on"], false);
    const direction = rawRel["direction"];
    if (direction !== undefined && direction !== "backward" && direction !== "forward") {
      fail("E-IR", `${label} chdf.relation.direction must be "backward" or "forward".`);
    }
    const allowExact = rawRel["allowExact"];
    if (allowExact !== undefined && typeof allowExact !== "boolean") {
      fail("E-IR", `${label} chdf.relation.allowExact must be a boolean.`);
    }
    let tolerance: { readonly kind: "fixed"; readonly ns: string } | undefined;
    if (rawRel["tolerance"] !== undefined) {
      const tol = rawRel["tolerance"];
      if (!isPlainObject(tol)) fail("E-IR", `${label} chdf.relation.tolerance must be a canonical FixedDuration object.`);
      checkClosedKeys(tol, FIXED_DUR_KEYS, `${label} chdf.relation.tolerance`);
      if (tol["kind"] !== "fixed" || typeof tol["ns"] !== "string" || !/^[1-9]\d*$/.test(tol["ns"])) {
        fail("E-IR", `${label} chdf.relation.tolerance must be { kind: "fixed", ns: "<positive digits>" }.`);
      }
      tolerance = F({ kind: "fixed" as const, ns: tol["ns"] });
    }
    let tieBreak: "unique" | readonly string[] | undefined;
    if (rawRel["tieBreak"] !== undefined) {
      const tb = rawRel["tieBreak"];
      if (tb === "unique") {
        tieBreak = "unique";
      } else if (Array.isArray(tb) && tb.length > 0 && tb.every((s) => typeof s === "string")) {
        tieBreak = F(tb.map((s) => ident(s)));
      } else {
        fail("E-IR", `${label} chdf.relation.tieBreak must be "unique" or a non-empty array of column names.`);
      }
    }
    let recordedAt: Extract<TableRelation, { readonly kind: "asof" }>["recordedAt"] | undefined;
    if (rawRel["recordedAt"] !== undefined) {
      const ra = rawRel["recordedAt"];
      if (!isPlainObject(ra)) fail("E-IR", `${label} chdf.relation.recordedAt must be a plain object.`);
      checkClosedKeys(ra, RECORDED_AT_KEYS, `${label} chdf.relation.recordedAt`);
      const rightCol = ident(assertText(ra["right"], `${label} chdf.relation.recordedAt.right`));
      if (ra["allowExact"] !== undefined && typeof ra["allowExact"] !== "boolean") {
        fail("E-IR", `${label} chdf.relation.recordedAt.allowExact must be a boolean.`);
      }
      const raAllowExact = ra["allowExact"] as boolean | undefined;
      if (ra["left"] !== undefined && ra["cutoff"] !== undefined) {
        fail("E-IR", `${label} chdf.relation.recordedAt cannot specify both left and cutoff.`);
      }
      if (ra["left"] !== undefined) {
        const leftCol = ident(assertText(ra["left"], `${label} chdf.relation.recordedAt.left`));
        recordedAt = F({ left: leftCol, right: rightCol, ...(raAllowExact !== undefined ? { allowExact: raAllowExact } : {}) });
      } else {
        const cutoff = readOptionalText(ra, "cutoff", `${label} chdf.relation.recordedAt`);
        recordedAt = F({ right: rightCol, ...(cutoff !== undefined ? { cutoff } : {}), ...(raAllowExact !== undefined ? { allowExact: raAllowExact } : {}) });
      }
    }
    return F({
      kind: "asof" as const,
      name: relName,
      to,
      ...(on !== undefined ? { on } : {}),
      time,
      ...(direction !== undefined ? { direction } : {}),
      ...(tolerance !== undefined ? { tolerance } : {}),
      ...(allowExact !== undefined ? { allowExact } : {}),
      ...(how !== undefined ? { how } : {}),
      ...(tieBreak !== undefined ? { tieBreak } : {}),
      ...(recordedAt !== undefined ? { recordedAt } : {}),
    });
  }

  const on = parseOnPairs(rawRel["on"], true)!;
  const expectRaw = rawRel["expect"];
  const cardRaw = rawRel["cardinality"];
  if (expectRaw !== undefined && expectRaw !== "1:1" && expectRaw !== "m:1") {
    fail("E-IR", `${label} chdf.relation.expect must be "1:1" or "m:1".`);
  }
  if (cardRaw !== undefined && cardRaw !== "1:1" && cardRaw !== "m:1" && cardRaw !== "1:m" && cardRaw !== "m:n") {
    fail("E-IR", `${label} chdf.relation.cardinality must be "1:1", "m:1", "1:m", or "m:n".`);
  }
  if (expectRaw !== undefined && cardRaw !== undefined && expectRaw !== cardRaw) {
    fail("E-IR", `${label} chdf.relation has conflicting expect (${expectRaw}) and cardinality (${cardRaw}).`);
  }
  if (expectRaw === undefined && cardRaw === undefined) {
    fail("E-IR", `${label} chdf.relation requires expect or cardinality.`);
  }
  return F({
    ...(kind !== undefined ? { kind } : {}),
    name: relName,
    to,
    on,
    ...(expectRaw !== undefined ? { expect: expectRaw } : {}),
    ...(cardRaw !== undefined ? { cardinality: cardRaw } : {}),
    ...(how !== undefined ? { how } : {}),
  });
}

function chdfCardinalityToOssie(card: "1:1" | "m:1" | "1:m" | "m:n"): OssieRelationship["cardinality"] {
  switch (card) {
    case "1:1": return "one_to_one";
    case "m:1": return "many_to_one";
    case "1:m": return "one_to_many";
    case "m:n": return "many_to_many";
  }
}

function ossieCardinalityToChdf(card: OssieRelationship["cardinality"] | undefined): {
  readonly expect?: "1:1" | "m:1";
  readonly cardinality?: "1:1" | "m:1" | "1:m" | "m:n";
} {
  switch (card) {
    case "one_to_one": return { expect: "1:1" };
    case "one_to_many": return { cardinality: "1:m" };
    case "many_to_many": return { cardinality: "m:n" };
    case "many_to_one":
    default:
      return { expect: "m:1" };
  }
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
  if (chdfExt && chdfExt["role"] !== undefined) {
    if (!isPlainObject(chdfExt["role"])) fail("E-IR", `${label} chdf.role must be a plain object.`);
    return validateChdfMeasureRole(chdfExt["role"] as Record<string, unknown>, label);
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

const NUMERIC_IR_TYPE_RE = /^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|Decimal(?:\(|32|64|128|256))/;
const NUMERIC_LIT_STR_RE = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

const KERNEL_TO_SQL: Readonly<Record<string, string>> = {
  sum: "SUM",
  mean: "AVG",
  min: "MIN",
  max: "MAX",
  count: "COUNT",
  nunique: "COUNT_DISTINCT",
  std: "STDDEV",
  var: "VARIANCE",
  first: "FIRST_VALUE",
  last: "LAST_VALUE",
  any: "ANY",
  anyLast: "ANY_LAST",
  argMax: "ARG_MAX",
  argMin: "ARG_MIN",
};

const BIN_OP_TO_SQL: Readonly<Record<string, string>> = {
  ADD: "+",
  SUB: "-",
  MUL: "*",
  DIV: "/",
  INT_DIV_OR_NULL: "DIV",
  MOD_OR_NULL: "%",
  EQ: "=",
  EQ_NULL_SAFE: "<=>",
  NEQ: "!=",
  LT: "<",
  LTE: "<=",
  GT: ">",
  GTE: ">=",
  AND: "AND",
  OR: "OR",
};

/** Render a chdf IR expression node into portable SQL text when representable. */
function irExprToSql(node: unknown): string | undefined {
  if (!isPlainObject(node)) return undefined;
  const kind = node["kind"];
  if (kind === "col" && typeof node["name"] === "string") {
    return node["name"];
  }
  if (kind === "lit") {
    const val = node["value"];
    if (val === null || val === undefined) return "NULL";
    if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
    if (typeof val === "number" || typeof val === "bigint") return String(val);
    if (typeof val === "string") {
      const ty = typeof node["type"] === "string" ? node["type"] : "";
      if (ty === "Bool" && (val === "true" || val === "false")) return val.toUpperCase();
      if (NUMERIC_IR_TYPE_RE.test(ty) && NUMERIC_LIT_STR_RE.test(val)) return val;
      return `'${val.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
    }
    return undefined;
  }
  if (kind === "agg" && typeof node["kernel"] === "string" && Array.isArray(node["args"])) {
    const kernel = node["kernel"];
    const sqlOp = KERNEL_TO_SQL[kernel] ?? kernel.toUpperCase();
    const args = node["args"].map(irExprToSql);
    if (args.some((a) => a === undefined)) return undefined;
    const hasWhere = node["where"] !== null && node["where"] !== undefined;
    const filterSql = hasWhere ? irExprToSql(node["where"]) : undefined;
    if (hasWhere && filterSql === undefined) return undefined;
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
    const op = node["op"];
    const lhs = irExprToSql(node["lhs"]);
    const rhs = irExprToSql(node["rhs"]);
    if (!lhs || !rhs) return undefined;
    if (op === "POW") return `POW(${lhs}, ${rhs})`;
    const sqlOp = BIN_OP_TO_SQL[op];
    if (!sqlOp) return undefined;
    return `(${lhs} ${sqlOp} ${rhs})`;
  }
  if (kind === "decimalDiv") {
    const num = irExprToSql(node["num"]);
    const den = irExprToSql(node["den"]);
    if (!num || !den) return undefined;
    return `(${num} / ${den})`;
  }
  if (kind === "unary" && typeof node["op"] === "string") {
    const arg = irExprToSql(node["arg"]);
    if (!arg) return undefined;
    switch (node["op"]) {
      case "NEG": return `(-${arg})`;
      case "NOT": return `(NOT ${arg})`;
      case "IS_NULL": return `(${arg} IS NULL)`;
      case "ABS": return `ABS(${arg})`;
      case "IS_NAN": return `isNaN(${arg})`;
      case "IS_FINITE": return `isFinite(${arg})`;
      case "IS_INFINITE": return `isInfinite(${arg})`;
      default: return undefined;
    }
  }
  if (kind === "case" && Array.isArray(node["branches"]) && node["branches"].length > 0) {
    const clauses: string[] = [];
    for (const br of node["branches"]) {
      if (!Array.isArray(br) || br.length !== 2) return undefined;
      const w = irExprToSql(br[0]);
      const th = irExprToSql(br[1]);
      if (!w || !th) return undefined;
      clauses.push(`WHEN ${w} THEN ${th}`);
    }
    const hasElse = node["otherwise"] !== null && node["otherwise"] !== undefined;
    const elseSql = hasElse ? irExprToSql(node["otherwise"]) : undefined;
    if (hasElse && elseSql === undefined) return undefined;
    return `CASE ${clauses.join(" ")}${elseSql !== undefined ? ` ELSE ${elseSql}` : ""} END`;
  }
  if (kind === "cast" && typeof node["to"] === "string") {
    const arg = irExprToSql(node["arg"]);
    if (!arg) return undefined;
    return `CAST(${arg} AS ${node["to"]})`;
  }
  return undefined;
}

type SqlTok =
  | { readonly t: "id"; readonly v: string }
  | { readonly t: "num"; readonly v: string }
  | { readonly t: "op"; readonly v: string };

function tokenizeSimpleSql(sqlText: string): readonly SqlTok[] | undefined {
  const toks: SqlTok[] = [];
  let i = 0;
  const n = sqlText.length;
  while (i < n) {
    const ch = sqlText[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(sqlText[j]!)) j++;
      toks.push({ t: "id", v: sqlText.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9]/.test(sqlText[j]!)) j++;
      if (j < n && sqlText[j] === "." && j + 1 < n && /[0-9]/.test(sqlText[j + 1]!)) {
        j++;
        while (j < n && /[0-9]/.test(sqlText[j]!)) j++;
      }
      toks.push({ t: "num", v: sqlText.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === ",") {
      toks.push({ t: "op", v: ch });
      i++;
      continue;
    }
    return undefined;
  }
  return toks;
}

function collectColNames(node: unknown, out: Set<string>): void {
  if (!isPlainObject(node)) return;
  if (node["kind"] === "col" && typeof node["name"] === "string") {
    out.add(node["name"]);
    return;
  }
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) {
      for (const el of v) collectColNames(el, out);
    } else if (isPlainObject(v)) {
      collectColNames(v, out);
    }
  }
}

/** Parse simple portable SQL expressions into safe-validated chdf IR expression nodes. */
function parseSimpleSqlToIr(sqlText: string, isMeasure: boolean, isDerived = false): unknown | undefined {
  const s = sqlText.trim();
  if (!s) return undefined;
  if (!isMeasure && SIMPLE_IDENT_RE.test(s)) {
    try {
      return loadExpr({ kind: "col", name: s }, { mode: "safe" });
    } catch {
      return undefined;
    }
  }
  const toks = tokenizeSimpleSql(s);
  if (!toks || toks.length === 0) return undefined;

  let pos = 0;
  let hasAgg = false;
  let hasCompound = false;

  const peek = (): SqlTok | undefined => toks[pos];
  const consume = (): SqlTok | undefined => toks[pos++];
  const matchOp = (v: string): boolean => {
    const t = peek();
    if (t && t.t === "op" && t.v === v) { pos++; return true; }
    return false;
  };

  const makeAgg = (kernel: string, args: unknown[], options: Record<string, unknown> = {}): unknown => {
    hasAgg = true;
    return { kind: "agg", kernel, args, options, where: null, distinct: false };
  };

  const parsePrimary = (): unknown | undefined => {
    const tok = peek();
    if (!tok) return undefined;
    if (tok.t === "op" && tok.v === "(") {
      consume();
      const inner = parseAdd();
      if (inner === undefined || !matchOp(")")) return undefined;
      return inner;
    }
    if (tok.t === "op" && tok.v === "-") {
      consume();
      const arg = parsePrimary();
      if (arg === undefined) return undefined;
      hasCompound = true;
      return { kind: "unary", op: "NEG", arg };
    }
    if (tok.t === "num") {
      consume();
      const isFloat = tok.v.includes(".");
      return { kind: "lit", type: isFloat ? "Float64" : "Int64", value: isFloat ? String(Number(tok.v)) : String(BigInt(tok.v)) };
    }
    if (tok.t === "id") {
      consume();
      const next = peek();
      if (next && next.t === "op" && next.v === "(") {
        consume();
        const fn = tok.v.toUpperCase();
        if (fn === "ABS") {
          const arg = parseAdd();
          if (arg === undefined || !matchOp(")")) return undefined;
          hasCompound = true;
          return { kind: "unary", op: "ABS", arg };
        }
        if (!isMeasure) return undefined;
        if (fn === "COUNT") {
          if (matchOp("*")) {
            if (!matchOp(")")) return undefined;
            return makeAgg("count", []);
          }
          const maybeDist = peek();
          if (maybeDist && maybeDist.t === "id" && maybeDist.v.toUpperCase() === "DISTINCT") {
            consume();
            const arg = parseAdd();
            if (arg === undefined || !matchOp(")")) return undefined;
            return makeAgg("nunique", [arg]);
          }
          const arg = parseAdd();
          if (arg === undefined || !matchOp(")")) return undefined;
          return makeAgg("count", [arg]);
        }
        const arg = parseAdd();
        if (arg === undefined || !matchOp(")")) return undefined;
        switch (fn) {
          case "SUM": return makeAgg("sum", [arg]);
          case "AVG":
          case "MEAN": return makeAgg("mean", [arg]);
          case "MIN": return makeAgg("min", [arg]);
          case "MAX": return makeAgg("max", [arg]);
          case "COUNT_DISTINCT":
          case "UNIQ":
          case "UNIQEXACT": return makeAgg("nunique", [arg]);
          case "STDDEV":
          case "STD": return makeAgg("std", [arg], { ddof: 1 });
          case "VARIANCE":
          case "VAR": return makeAgg("var", [arg], { ddof: 1 });
          case "FIRST_VALUE":
          case "FIRST": return makeAgg("first", [arg]);
          case "LAST_VALUE":
          case "LAST": return makeAgg("last", [arg]);
          case "ANY": return makeAgg("any", [arg]);
          case "ANY_LAST": return makeAgg("anyLast", [arg]);
          default: return undefined;
        }
      }
      return { kind: "col", name: tok.v };
    }
    return undefined;
  };

  const parseMul = (): unknown | undefined => {
    let lhs = parsePrimary();
    if (lhs === undefined) return undefined;
    while (true) {
      const tok = peek();
      if (!tok || tok.t !== "op" || (tok.v !== "*" && tok.v !== "/")) break;
      consume();
      const rhs = parsePrimary();
      if (rhs === undefined) return undefined;
      hasCompound = true;
      lhs = { kind: "bin", op: tok.v === "*" ? "MUL" : "DIV", lhs, rhs };
    }
    return lhs;
  };

  const parseAdd = (): unknown | undefined => {
    let lhs = parseMul();
    if (lhs === undefined) return undefined;
    while (true) {
      const tok = peek();
      if (!tok || tok.t !== "op" || (tok.v !== "+" && tok.v !== "-")) break;
      consume();
      const rhs = parseMul();
      if (rhs === undefined) return undefined;
      hasCompound = true;
      lhs = { kind: "bin", op: tok.v === "+" ? "ADD" : "SUB", lhs, rhs };
    }
    return lhs;
  };

  const parsed = parseAdd();
  if (parsed === undefined || pos !== toks.length) return undefined;
  if (isMeasure && !isDerived && !hasAgg) return undefined;
  if (isMeasure && isDerived && hasAgg) return undefined;
  if (!isMeasure && hasAgg) return undefined;
  void hasCompound;
  try {
    return loadExpr(parsed, { mode: "safe" });
  } catch {
    return undefined;
  }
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
  let deps: readonly string[] | undefined;
  if (chdfExt && chdfExt["deps"] !== undefined) {
    if (!Array.isArray(chdfExt["deps"]) || chdfExt["deps"].some((d) => typeof d !== "string")) {
      fail("E-IR", `${label} chdf.deps must be an array of measure names.`);
    }
    deps = F(chdfExt["deps"].map((d) => ident(d)));
  }
  const irExpr = chdfExt?.["expr"] !== undefined
    ? loadExpr(chdfExt["expr"], { mode: "safe" })
    : parseSimpleSqlToIr(expression, true, kind === "derived");
  if (kind === "derived" && deps === undefined && irExpr !== undefined) {
    const inferred = new Set<string>();
    collectColNames(irExpr, inferred);
    if (inferred.size > 0) deps = F([...inferred]);
  }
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
      const irExpr = fChdfExt?.["expr"] !== undefined
        ? loadExpr(fChdfExt["expr"], { mode: "safe" })
        : parseSimpleSqlToIr(expr, false);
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
    let baseRoles: Record<string, unknown> = {};
    if (dsChdfExt && dsChdfExt["roles"] !== undefined) {
      if (!isPlainObject(dsChdfExt["roles"])) {
        fail("E-IR", `${dsLabel} chdf.roles must be a plain object.`);
      }
      if (Object.keys(dsChdfExt["roles"]).length > 0) {
        baseRoles = { ...readRoles(dsChdfExt["roles"]) };
      }
    }
    if (baseRoles["eventTime"] === undefined && timeDimensions.length === 1) {
      baseRoles["eventTime"] = timeDimensions[0]!.name;
    }
    const roles = Object.keys(baseRoles).length > 0 ? readRoles(baseRoles) : undefined;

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
    const from = userName(r["from"], `${rLabel}.from`);
    const to = userName(r["to"], `${rLabel}.to`);
    const relKey = `${from}\0${relName}`;
    if (seenRels.has(relKey)) {
      fail("E-DUPCOL", `Duplicate Ossie relationship ${JSON.stringify(relName)} on dataset ${JSON.stringify(from)}.`);
    }
    seenRels.add(relKey);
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
    if (rChdfExt && rChdfExt["relation"] !== undefined) {
      list.push(validateChdfRelation(rChdfExt["relation"], rLabel));
    } else if (joinType === "asof" && fromColumns.length > 0) {
      const pairs = fromColumns.map((col, idx) => F([ident(col), ident(toColumns[idx]!)] as const));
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
      const cardSpec = ossieCardinalityToChdf(cardinality);
      list.push(
        F({
          kind: "equi",
          name: relName,
          to: F({ database: toDs.database, table: toDs.table }),
          on: F(fromColumns.map((col, idx) => F([ident(col), ident(toColumns[idx]!)] as const))),
          ...cardSpec,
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
  const rawCandidate = (database: string, table: string): string =>
    (tableNameCount.get(table) ?? 0) > 1 ? `${database}_${table}` : table;
  const candCount = new Map<string, number>();
  for (const tk of tableKeys) {
    const c = rawCandidate(tk.database, tk.table);
    candCount.set(c, (candCount.get(c) ?? 0) + 1);
  }
  const datasetNameByKey = new Map<string, string>();
  const usedDatasetNames = new Set<string>();
  for (const tk of tableKeys) {
    const key = `${tk.database}.${tk.table}`;
    const c = rawCandidate(tk.database, tk.table);
    let candidate = (candCount.get(c) ?? 0) > 1 ? `${tk.database}_${tk.table}` : c;
    if (usedDatasetNames.has(candidate)) {
      let n = 2;
      while (usedDatasetNames.has(`${candidate}_${n}`)) n++;
      candidate = `${candidate}_${n}`;
    }
    usedDatasetNames.add(candidate);
    datasetNameByKey.set(key, candidate);
  }
  const datasetNameFor = (database: string, table: string): string =>
    datasetNameByKey.get(`${database}.${table}`) ?? rawCandidate(database, table);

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
      const effCard = r.kind !== "asof" ? (r.cardinality ?? r.expect) : undefined;
      relationships.push(
        F({
          name: r.name,
          from: dsName,
          to: targetName,
          ...(fromCols.length > 0 ? { from_columns: F(fromCols), to_columns: F(toCols) } : {}),
          join_type: r.kind === "asof" ? "asof" : (r.how ?? "left"),
          ...(effCard !== undefined ? { cardinality: chdfCardinalityToOssie(effCard) } : {}),
          ...(includeExt ? { nonportable_extensions: F({ chdf: F({ relation: r }) }) } : {}),
        }),
      );
    }
    for (const r of td?.relations ?? []) {
      if (ovRelByName.has(r.name)) continue;
      const dot = r.to.indexOf(".");
      const targetDb = dot >= 0 ? r.to.slice(0, dot) : database;
      const targetTbl = dot >= 0 ? r.to.slice(dot + 1) : r.to;
      const effCard = r.kind !== "asof" ? (r.cardinality ?? r.expect) : undefined;
      relationships.push(
        F({
          name: r.name,
          from: dsName,
          to: ident(datasetNameFor(targetDb, targetTbl)),
          join_type: r.kind === "asof" ? "asof" : "left",
          ...(effCard !== undefined ? { cardinality: chdfCardinalityToOssie(effCard) } : {}),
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
