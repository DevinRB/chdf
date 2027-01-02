// Deterministic, deeply frozen JSON Schema emission for chdf queries and semantic models (L5, L10; decisions 0121, 0176, 0192).
//
// Extracted into a standalone zero-dependency pure module so core `SemanticModel.toJsonSchema()`
// delegates here without pulling CSV/TSV/Arrow/JSON I/O parsers into the core bundle.

import type {
  AnyFrame,
  ChDtype,
  Domain,
  JsonSchema,
  JsonSchemaInput,
  JsonSchemaObject,
  JsonSchemaOptions,
  ModelDescription,
  ParamInfo,
  QueryJsonSchema,
  RequestPolicy,
  ResultColumn,
  SemanticModel,
} from "../spec/contracts.ts";
import { geoWireDtype, parseDtype } from "./dtype.ts";
import { fail } from "./errors.ts";

const SCHEMA_2020_12 = "https://json-schema.org/draft/2020-12/schema";
const SCHEMA_DRAFT_07 = "http://json-schema.org/draft-07/schema#";
const SAFE_MIN_NUM = -9_007_199_254_740_991;
const SAFE_MAX_NUM = 9_007_199_254_740_991;
const INT_RE = /^-?(?:0|[1-9]\d*)$/;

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
      return cur.fixed !== undefined ? { type: "string", maxLength: cur.fixed } : { type: "string" };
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
    case "geo": {
      if (cur.geo === "Geometry") {
        return {
          anyOf: [
            {
              type: "object",
              properties: {
                type: { type: "string", enum: ["Point", "Ring", "LineString", "MultiPoint", "MultiLineString", "Polygon", "MultiPolygon"] },
                coordinates: { type: "array" },
              },
              required: ["type", "coordinates"],
              additionalProperties: false,
            },
            { type: "null" },
          ],
        };
      }
      return dtypeToJsonSchema(geoWireDtype(cur.geo), mode, bigintAsString, draft);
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

const DEFAULT_SCHEMA_MAX_HOPS = 4;
const HARD_SCHEMA_MAX_HOPS = 16;
const MAX_SCHEMA_REL_NODES = 256;

const IMPOSSIBLE_STRING_SCHEMA: JsonSchemaObject = { type: "string", minLength: 1, maxLength: 0, pattern: "^[^\\s\\S]$" };
const ABSENT_PROP_SCHEMA: JsonSchemaObject = { allOf: [{ type: "string" }, { type: "number" }] };

export interface ModelMeasureSchemaHint {
  readonly typeText: string;
  readonly nullable: boolean;
  readonly numeric: boolean;
  readonly deltaTypeText?: string;
}

export interface ModelDimSchemaHint {
  readonly typeText: string;
  readonly nullable: boolean;
}

export interface ModelRollupSchemaHint {
  readonly typeText: string;
  readonly nullable: boolean;
  readonly numeric: boolean;
  readonly deltaTypeText?: string;
  readonly rollable: boolean;
}

export interface ModelTableSchemaHint {
  readonly eventTime?: string;
  readonly measures: ReadonlyMap<string, ModelMeasureSchemaHint>;
  readonly dimensions: ReadonlyMap<string, ModelDimSchemaHint>;
  readonly relationHow: ReadonlyMap<string, "left" | "inner">;
  readonly rollupRoles: ReadonlyMap<string, ModelRollupSchemaHint>;
}

const MODEL_SCHEMA_HINTS = new WeakMap<object, ReadonlyMap<string, ModelTableSchemaHint>>();

/** Internal registry letting `createModel()` attach exact measure/dimension dtypes & relation join kinds to `ModelDescription` without changing its public shape. */
export function registerModelSchemaHints(desc: object, hints: ReadonlyMap<string, ModelTableSchemaHint>): void {
  MODEL_SCHEMA_HINTS.set(desc, hints);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isScalarDtype(dtype: ChDtype): boolean {
  let cur = unwrapSchemaWrappers(dtype);
  if (cur.kind === "nullable") cur = unwrapSchemaWrappers(cur.inner);
  return (
    cur.kind !== "array" &&
    cur.kind !== "map" &&
    cur.kind !== "tuple" &&
    cur.kind !== "json" &&
    cur.kind !== "opaque"
  );
}

function makeNullableSchema(schema: JsonSchema): JsonSchema {
  if (Object.keys(schema).length === 0) return {};
  if (schema.type === "null") return schema;
  const { description, ...rest } = schema;
  if (rest.anyOf) {
    if (rest.anyOf.some((b) => b.type === "null")) return schema;
    return {
      ...rest,
      anyOf: [...rest.anyOf, { type: "null" }],
      ...(description !== undefined ? { description } : {}),
    };
  }
  return {
    anyOf: [rest, { type: "null" }],
    ...(description !== undefined ? { description } : {}),
  };
}

function mergeSchemaBranches(a: JsonSchema, b: JsonSchema): JsonSchema {
  if (Object.keys(a).length === 0 || Object.keys(b).length === 0) return {};
  const { description: descA, ...restA } = a;
  const { description: descB, ...restB } = b;
  const branchesA: readonly JsonSchema[] = restA.anyOf ?? [restA];
  const branchesB: readonly JsonSchema[] = restB.anyOf ?? [restB];
  const seen = new Set<string>();
  const merged: JsonSchema[] = [];
  for (const br of [...branchesA, ...branchesB]) {
    const key = JSON.stringify(br);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(br);
    }
  }
  const description = descA ?? descB;
  if (merged.length === 1) {
    return description !== undefined ? { ...merged[0]!, description } : merged[0]!;
  }
  return {
    anyOf: merged,
    ...(description !== undefined ? { description } : {}),
  };
}

function schemaFromTypeText(
  typeText: string,
  nullableFlag: boolean,
  bigintAsString: "unsafe" | "always",
  draft: "2020-12" | "draft-07",
  domain?: Domain,
): { readonly schema: JsonSchema; readonly dtype: ChDtype } {
  let dtype: ChDtype = typeText ? parseDtype(typeText) : { kind: "opaque", text: "" };
  const unwrapped = unwrapSchemaWrappers(dtype);
  if (nullableFlag && unwrapped.kind !== "nullable" && unwrapped.kind !== "opaque" && isScalarDtype(dtype)) {
    dtype = { kind: "nullable", inner: dtype };
  }
  const base = dtypeToJsonSchema(dtype, "row", bigintAsString, draft);
  return { schema: applyParamDomain(dtype, base, domain), dtype };
}

interface RelDimInfo {
  readonly targetTable: string;
  readonly colName: string;
  readonly isDim: boolean;
  readonly throughLeft: boolean;
}

interface TableSchemaScope {
  readonly fullName: string;
  readonly hasColumnMeta: boolean;
  readonly eventTimeCol?: string;
  readonly selectDims: readonly string[];
  readonly groupDims: readonly string[];
  readonly filterDims: readonly string[];
  readonly declaredMeasures: readonly string[];
  readonly rollupCols: readonly string[];
  readonly allOutputMeasures: readonly string[];
  readonly numericOutputMeasures: ReadonlySet<string>;
  readonly compareCols: readonly string[];
  readonly allowedTimeCols: readonly string[];
  readonly onGroupTimeCols: readonly string[];
  readonly onFilterTimeCols: readonly string[];
  readonly outputTimeCols: readonly string[];
  readonly havingCols: readonly string[];
  readonly orderByCols: readonly string[];
  readonly canCompare: boolean;
  readonly canEmitTotals: boolean;
  readonly relDimInfos: ReadonlyMap<string, RelDimInfo>;
  readonly fanoutMeasureInfos: ReadonlyMap<string, { readonly hint?: ModelMeasureSchemaHint; readonly description?: string }>;
}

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
  const checkNonNegPolicyInt = (val: unknown, name: string): void => {
    if (val !== undefined && (!Number.isSafeInteger(val) || (val as number) < 0)) {
      fail("E-IR", `RequestPolicy.${name} must be a non-negative integer.`);
    }
  };
  checkNonNegPolicyInt(policy?.maxHops, "maxHops");
  checkNonNegPolicyInt(policy?.maxGroupBy, "maxGroupBy");
  checkNonNegPolicyInt(policy?.maxWhereClauses, "maxWhereClauses");
  checkNonNegPolicyInt(policy?.maxLimit, "maxLimit");

  const modelHints = MODEL_SCHEMA_HINTS.get(desc);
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
  const hopLimit = policy?.maxHops !== undefined ? Math.min(policy.maxHops, HARD_SCHEMA_MAX_HOPS) : DEFAULT_SCHEMA_MAX_HOPS;
  const hasTimeOverrideGuard = Boolean(policy?.requireTimeRange || policy?.maxWindow !== undefined);

  const filterList = (items: Iterable<string>, ...sets: (ReadonlySet<string> | undefined)[]): string[] => {
    const out: string[] = [];
    for (const item of items) {
      if (sets.every((s) => s === undefined || s.has(item))) out.push(item);
    }
    return out;
  };

  const collectTableScope = (tb: ModelDescription["tables"][number]): TableSchemaScope => {
    const fullName = `${tb.database}.${tb.table}`;
    const tableHint = modelHints?.get(fullName);
    const dims = new Set<string>();
    const timeCols = new Set<string>();
    const rawRollupCols = new Set<string>();
    const relDimInfos = new Map<string, RelDimInfo>();

    let eventTimeCol = tableHint?.eventTime ?? tb.roles?.eventTime;
    for (const c of tb.columns) dims.add(c);
    for (const d of tb.dimensions) dims.add(d.name);
    for (const cm of tb.columnMeta ?? []) {
      if (cm.roles?.includes("eventTime")) {
        if (eventTimeCol === undefined) eventTimeCol = cm.name;
        timeCols.add(cm.name);
      } else if (cm.typeText && /^(?:Nullable\(|LowCardinality\()*(?:Date(?:32)?|DateTime(?:64)?)/.test(cm.typeText)) {
        timeCols.add(cm.name);
      }
      if (tableHint) {
        if (tableHint.rollupRoles.get(cm.name)?.rollable) rawRollupCols.add(cm.name);
      } else if (cm.roles?.includes("measure") && cm.measureRole?.kind !== "nonAdditive" && cm.measureRole?.kind !== "none") {
        rawRollupCols.add(cm.name);
      }
    }
    if (eventTimeCol !== undefined) timeCols.add(eventTimeCol);

    // Multi-hop BFS relation traversal honoring policy.maxHops and cumulative policy.allowRelations
    // while bounding cyclic/self-referential graphs safely.
    if (hopLimit > 0) {
      let visitedNodes = 0;
      const queue: {
        readonly cur: ModelDescription["tables"][number];
        readonly curFull: string;
        readonly prefix: string;
        readonly depth: number;
        readonly throughLeft: boolean;
      }[] = [{ cur: tb, curFull: fullName, prefix: "", depth: 0, throughLeft: false }];
      while (queue.length) {
        const item = queue.shift()!;
        if (item.depth >= hopLimit) continue;
        const curHint = modelHints?.get(item.curFull);
        for (const rel of item.cur.relations) {
          if (visitedNodes >= MAX_SCHEMA_REL_NODES) break;
          if (rel.cardinality === "1:m" || rel.cardinality === "m:n") continue;
          const nextPrefix = item.prefix ? `${item.prefix}.${rel.name}` : rel.name;
          if (allowRelSet && !allowRelSet.has(nextPrefix)) continue;
          const target = byFull.get(rel.to);
          if (!target) continue;
          visitedNodes++;
          const relHow = curHint?.relationHow.get(rel.name) ?? "left";
          const nextLeft = item.throughLeft || relHow === "left";
          for (const tc of target.columns) {
            const path = `${nextPrefix}.${tc}`;
            dims.add(path);
            if (!relDimInfos.has(path)) {
              relDimInfos.set(path, { targetTable: rel.to, colName: tc, isDim: false, throughLeft: nextLeft });
            }
          }
          for (const td of target.dimensions) {
            const path = `${nextPrefix}.${td.name}`;
            dims.add(path);
            if (!relDimInfos.has(path)) {
              relDimInfos.set(path, { targetTable: rel.to, colName: td.name, isDim: true, throughLeft: nextLeft });
            }
          }
          if (item.depth + 1 < hopLimit) {
            queue.push({ cur: target, curFull: rel.to, prefix: nextPrefix, depth: item.depth + 1, throughLeft: nextLeft });
          }
        }
      }
    }

    const fanoutMeasureInfos = new Map<string, { readonly hint?: ModelMeasureSchemaHint; readonly description?: string }>();
    const rawDeclaredMeasures: string[] = tb.measures.map((m) => m.name);
    if (hopLimit >= 1) {
      for (const rel of tb.relations) {
        if (rel.cardinality !== "1:m" && rel.cardinality !== "m:n") continue;
        if (allowRelSet && !allowRelSet.has(rel.name)) continue;
        const target = byFull.get(rel.to);
        if (!target) continue;
        const targetHint = modelHints?.get(rel.to);
        for (const tm of target.measures) {
          if (tm.kind !== "base") continue;
          const dottedName = `${rel.name}.${tm.name}`;
          rawDeclaredMeasures.push(dottedName);
          fanoutMeasureInfos.set(dottedName, {
            ...(targetHint?.measures.get(tm.name) ? { hint: targetHint.measures.get(tm.name)! } : {}),
            ...(tm.description ? { description: tm.description } : {}),
          });
        }
      }
    }

    const selectDims = filterList(dims, allowDimSet);
    const groupDims = filterList(dims, allowDimSet, allowGroupSet);
    const filterDims = filterList(dims, allowDimSet, allowFilterSet);
    const declaredMeasures = filterList(rawDeclaredMeasures, allowMeasureSet);
    const rollupCols = filterList(rawRollupCols, allowMeasureSet);
    const allOutputMeasures = dedupePreserveOrder([...declaredMeasures, ...rollupCols]) as string[];

    const numericOutputMeasures = new Set<string>();
    for (const m of allOutputMeasures) {
      const mHint = tableHint?.measures.get(m) ?? fanoutMeasureInfos.get(m)?.hint ?? tableHint?.rollupRoles.get(m);
      if (!mHint || mHint.numeric) numericOutputMeasures.add(m);
    }

    let baseAllowedTimeCols = filterList(timeCols, allowDimSet);
    if (hasTimeOverrideGuard && eventTimeCol !== undefined) {
      baseAllowedTimeCols = baseAllowedTimeCols.filter((c) => c === eventTimeCol || Boolean(allowDimSet?.has(c)));
    }
    const onGroupTimeCols = filterList(baseAllowedTimeCols, allowGroupSet);
    const onFilterTimeCols = filterList(baseAllowedTimeCols, allowFilterSet);
    const allowedTimeCols = dedupePreserveOrder([...onGroupTimeCols, ...onFilterTimeCols]) as string[];

    const hasColumnMeta = tb.columnMeta !== undefined;
    const canBucket = allOutputMeasures.length > 0 && policy?.maxGroupBy !== 0;
    const outputTimeCols = canBucket
      ? (dedupePreserveOrder([...onGroupTimeCols, ...(eventTimeCol !== undefined ? [eventTimeCol] : [])]) as string[])
      : [];
    const canCompare =
      canBucket &&
      (outputTimeCols.length > 0 || !hasColumnMeta);
    const canEmitTotals =
      canBucket &&
      (groupDims.length > 0 || outputTimeCols.length > 0 || !hasColumnMeta);

    const compareCols = canCompare
      ? (dedupePreserveOrder(
          allOutputMeasures.flatMap((m) =>
            numericOutputMeasures.has(m) ? [`${m}_prev`, `${m}_delta`, `${m}_pct`] : [`${m}_prev`],
          ),
        ) as string[])
      : [];

    const havingDims = filterList(
      dedupePreserveOrder([...groupDims, ...outputTimeCols]) as string[],
      allowDimSet,
      allowFilterSet,
    );
    const havingCols = dedupePreserveOrder([...allOutputMeasures, ...compareCols, ...havingDims]) as string[];
    const orderByCols = dedupePreserveOrder([
      ...selectDims,
      ...groupDims,
      ...outputTimeCols,
      ...allOutputMeasures,
      ...compareCols,
    ]) as string[];

    return {
      fullName,
      hasColumnMeta,
      ...(eventTimeCol !== undefined ? { eventTimeCol } : {}),
      selectDims,
      groupDims,
      filterDims,
      declaredMeasures,
      rollupCols,
      allOutputMeasures,
      numericOutputMeasures,
      compareCols,
      allowedTimeCols,
      onGroupTimeCols,
      onFilterTimeCols,
      outputTimeCols,
      havingCols,
      orderByCols,
      canCompare,
      canEmitTotals,
      relDimInfos,
      fanoutMeasureInfos,
    };
  };

  const tableScopes = tables.map(collectTableScope);
  const defsKey = draft === "2020-12" ? "$defs" : "definitions";
  const refPrefix = draft === "2020-12" ? "#/$defs/" : "#/definitions/";
  const defs: Record<string, JsonSchema> = {};
  const usedDefNames = new Set<string>(["WhereExpr", "HavingExpr"]);

  const uniqueDefName = (base: string, fullName: string): string => {
    const safe = fullName.replace(/[^A-Za-z0-9_]/g, "_");
    let candidate = `${base}_${safe}`;
    let n = 2;
    while (usedDefNames.has(candidate)) {
      candidate = `${base}_${safe}_${n++}`;
    }
    usedDefNames.add(candidate);
    return candidate;
  };

  const compareSuffixPatternFor = (measures: readonly string[]): string | undefined =>
    measures.length ? `^(?:${measures.map(escapeRegex).join("|")}).+$` : undefined;

  const stringEnumOrImpossible = (choices: readonly string[]): JsonSchemaObject =>
    choices.length ? { type: "string", enum: choices } : IMPOSSIBLE_STRING_SCHEMA;

  const colWithCustomSuffixSchema = (choices: readonly string[], suffixPattern: string | undefined): JsonSchemaObject => {
    const base = stringEnumOrImpossible(choices);
    if (!suffixPattern) return base;
    return choices.length
      ? { anyOf: [base, { type: "string", pattern: suffixPattern }] }
      : { type: "string", pattern: suffixPattern };
  };

  const buildFilterClauseSchema = (colSchema: JsonSchema): JsonSchemaObject => ({
    type: "object",
    properties: {
      col: colSchema,
      op: { type: "string", enum: REQUEST_WHERE_OPS },
      value: {},
      values: { type: "array", items: {} },
      low: {},
      high: {},
    },
    required: ["col", "op"],
    additionalProperties: false,
  });

  const registerFilterTreeDef = (defName: string, colSchema: JsonSchema): JsonSchemaObject => {
    const ref: JsonSchemaObject = { $ref: `${refPrefix}${defName}` };
    const leaf = buildFilterClauseSchema(colSchema);
    const tree: JsonSchemaObject = {
      anyOf: [
        leaf,
        { type: "object", properties: { and: { type: "array", items: ref, minItems: 1 } }, required: ["and"], additionalProperties: false },
        { type: "object", properties: { or: { type: "array", items: ref, minItems: 1 } }, required: ["or"], additionalProperties: false },
        { type: "object", properties: { not: ref }, required: ["not"], additionalProperties: false },
      ],
    };
    setProp(defs, defName, tree);
    return ref;
  };

  const buildOrderBySchema = (colSchema: JsonSchema, isEmpty: boolean, withDescriptions: boolean): JsonSchemaObject => {
    const stringBranches: readonly JsonSchema[] = colSchema.anyOf ? colSchema.anyOf : [colSchema];
    return {
      type: "array",
      items: {
        anyOf: [
          ...stringBranches,
          {
            type: "object",
            properties: {
              by: colSchema,
              dir: { type: "string", enum: ["asc", "desc"] },
              nulls: { type: "string", enum: ["first", "last"] },
            },
            required: ["by"],
            additionalProperties: false,
          },
        ],
      },
      ...(isEmpty ? { maxItems: 0 } : {}),
      ...(withDescriptions ? { description: "Output sort specification." } : {}),
    };
  };

  const whereShorthandValueSchema: JsonSchemaObject = {
    anyOf: [
      { type: "string" },
      { type: "number" },
      { type: "boolean" },
      { type: "null" },
      { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] } },
    ],
  };

  const buildScopedProps = (
    scope: TableSchemaScope,
    whereDefName: string,
    havingDefName: string,
    withDescriptions: boolean,
  ): Record<string, JsonSchema> => {
    const props: Record<string, JsonSchema> = {};

    setProp(props, "select", {
      type: "array",
      items: stringEnumOrImpossible(scope.selectDims),
      minItems: 1,
      ...(scope.selectDims.length === 0 ? { maxItems: 0 } : {}),
      ...(withDescriptions ? { description: "Detail / drill-through columns (mutually exclusive with measures and rollup)." } : {}),
    });

    setProp(props, "by", {
      type: "array",
      items: stringEnumOrImpossible(scope.groupDims),
      ...(scope.groupDims.length === 0
        ? { maxItems: 0 }
        : policy?.maxGroupBy !== undefined
          ? { maxItems: policy.maxGroupBy }
          : {}),
      ...(withDescriptions ? { description: "Grouping dimensions." } : {}),
    });

    setProp(props, "measures", {
      type: "array",
      items: stringEnumOrImpossible(scope.declaredMeasures),
      minItems: 1,
      ...(scope.declaredMeasures.length === 0 ? { maxItems: 0 } : {}),
      ...(withDescriptions ? { description: "Declared measures to aggregate." } : {}),
    });

    const rollupBoolBranch: JsonSchemaObject =
      scope.rollupCols.length === 0 && (scope.hasColumnMeta || tables.length === 0)
        ? { const: false }
        : { type: "boolean" };
    const rollupArrayBranch: JsonSchemaObject = scope.rollupCols.length
      ? { type: "array", items: { type: "string", enum: scope.rollupCols }, minItems: 1 }
      : scope.hasColumnMeta || tables.length === 0
        ? { type: "array", items: IMPOSSIBLE_STRING_SCHEMA, minItems: 1, maxItems: 0 }
        : { type: "array", items: { type: "string" }, minItems: 1 };
    setProp(props, "rollup", {
      anyOf: [rollupBoolBranch, rollupArrayBranch],
      ...(withDescriptions ? { description: "Role-driven safe measure roll-up (boolean or measure-role column list)." } : {}),
    });

    const whereRef = registerFilterTreeDef(whereDefName, stringEnumOrImpossible(scope.filterDims));
    const mapProps: Record<string, JsonSchema> = {};
    for (const dim of scope.filterDims) setProp(mapProps, dim, whereShorthandValueSchema);
    const whereMapSchema: JsonSchemaObject = {
      type: "object",
      properties: mapProps,
      additionalProperties: false,
      ...(policy?.maxWhereClauses !== undefined ? { maxProperties: policy.maxWhereClauses } : {}),
    };
    setProp(props, "where", {
      anyOf: [
        {
          type: "array",
          items: whereRef,
          ...(scope.filterDims.length === 0
            ? { maxItems: 0 }
            : policy?.maxWhereClauses !== undefined
              ? { maxItems: policy.maxWhereClauses }
              : {}),
        },
        whereMapSchema,
      ],
      ...(withDescriptions ? { description: "Pre-aggregation row filter predicates (clause array or equality-map shorthand)." } : {}),
    });

    const suffixPattern = scope.canCompare ? compareSuffixPatternFor(scope.allOutputMeasures) : undefined;
    const havingColSchema = colWithCustomSuffixSchema(scope.havingCols, suffixPattern);
    const havingRef = registerFilterTreeDef(havingDefName, havingColSchema);
    const havingEmpty = scope.havingCols.length === 0 && !suffixPattern;
    setProp(props, "having", {
      type: "array",
      items: havingRef,
      ...(havingEmpty
        ? { maxItems: 0 }
        : policy?.maxWhereClauses !== undefined
          ? { maxItems: policy.maxWhereClauses }
          : {}),
      ...(withDescriptions ? { description: "Post-aggregation measure, compare, or grouping-column filter predicates." } : {}),
    });

    const onImpossible =
      scope.allowedTimeCols.length === 0 &&
      (scope.hasColumnMeta ||
        allowDimSet !== undefined ||
        allowGroupSet !== undefined ||
        allowFilterSet !== undefined ||
        tables.length === 0);
    setProp(
      props,
      "on",
      scope.allowedTimeCols.length
        ? {
            type: "string",
            enum: scope.allowedTimeCols,
            ...(withDescriptions ? { description: "Temporal column for bucketing or timeRange." } : {}),
          }
        : onImpossible
          ? {
              ...IMPOSSIBLE_STRING_SCHEMA,
              ...(withDescriptions ? { description: "Temporal column for bucketing or timeRange." } : {}),
            }
          : {
              type: "string",
              minLength: 1,
              ...(withDescriptions ? { description: "Temporal column for bucketing or timeRange." } : {}),
            },
    );

    const orderByColSchema = colWithCustomSuffixSchema(scope.orderByCols, suffixPattern);
    const orderByEmpty = scope.orderByCols.length === 0 && !suffixPattern;
    setProp(props, "orderBy", buildOrderBySchema(orderByColSchema, orderByEmpty, withDescriptions));

    return props;
  };

  const buildCrossFieldRules = (scope: TableSchemaScope | undefined): JsonSchemaObject[] => {
    const rules: JsonSchemaObject[] = [];

    // 1. Mode exclusivity: exactly one of `measures`, active `rollup`, or `select`; `select` forbids aggregation-only fields.
    rules.push({
      oneOf: [
        {
          required: ["measures"],
          properties: {
            select: ABSENT_PROP_SCHEMA,
            rollup: { const: false },
          },
        },
        {
          required: ["rollup"],
          properties: {
            measures: ABSENT_PROP_SCHEMA,
            select: ABSENT_PROP_SCHEMA,
            rollup: { anyOf: [{ const: true }, { type: "array", minItems: 1 }] },
          },
        },
        {
          required: ["select"],
          properties: {
            measures: ABSENT_PROP_SCHEMA,
            rollup: { const: false },
            by: ABSENT_PROP_SCHEMA,
            every: ABSENT_PROP_SCHEMA,
            having: ABSENT_PROP_SCHEMA,
            totals: ABSENT_PROP_SCHEMA,
            compare: ABSENT_PROP_SCHEMA,
          },
        },
      ],
    });

    // 2. `compare` requires `every` (and cannot run on tables without compare support).
    if (scope && !scope.canCompare && scope.hasColumnMeta) {
      rules.push({ properties: { compare: ABSENT_PROP_SCHEMA } });
    } else {
      rules.push({
        if: { required: ["compare"] },
        then: { required: ["every"] },
      });
    }

    // 3. `cursor` requires non-empty `orderBy` and cannot be combined with `offset`.
    rules.push({
      if: { required: ["cursor"] },
      then: {
        required: ["orderBy"],
        properties: {
          orderBy: { type: "array", minItems: 1 },
          offset: ABSENT_PROP_SCHEMA,
        },
      },
    });

    // 4. `offset` requires `limit` when policy does not inject a default `maxLimit`.
    if (policy?.maxLimit === undefined) {
      rules.push({
        if: { required: ["offset"] },
        then: { required: ["limit"] },
      });
    }

    // 5. `maxGroupBy` counts `every` as +1 grouping dimension alongside `by`.
    if (policy?.maxGroupBy === 0) {
      rules.push({ properties: { every: ABSENT_PROP_SCHEMA } });
    } else if (policy?.maxGroupBy !== undefined && policy.maxGroupBy >= 1) {
      rules.push({
        if: { required: ["every"] },
        then: { properties: { by: { type: "array", maxItems: policy.maxGroupBy - 1 } } },
      });
    }

    // 6. `requireTimeRange` requires at least one time-bounding field (`last`, `timeRange`, or `where`).
    if (policy?.requireTimeRange) {
      rules.push({
        anyOf: [{ required: ["last"] }, { required: ["timeRange"] }, { required: ["where"] }],
      });
    }

    if (scope) {
      // 7. Tables without a default `eventTime` role require explicit `on` for `every`, `last`, or `timeRange`.
      if (scope.hasColumnMeta && scope.eventTimeCol === undefined) {
        rules.push({
          if: { anyOf: [{ required: ["every"] }, { required: ["last"] }, { required: ["timeRange"] }] },
          then: { required: ["on"] },
        });
      }

      // 8. Enforce split `allowGroupDimensions` / `allowFilterDimensions` on `on` (H-25 parity).
      if (allowGroupSet !== undefined) {
        rules.push({
          if: { required: ["every"] },
          then: { properties: { on: stringEnumOrImpossible(scope.onGroupTimeCols) } },
        });
      }
      if (allowFilterSet !== undefined) {
        rules.push({
          if: { anyOf: [{ required: ["timeRange"] }, { required: ["last"] }, { required: ["compare"] }] },
          then: { properties: { on: stringEnumOrImpossible(scope.onFilterTimeCols) } },
        });
      }

      // 9. Strict enum on `having` and `orderBy` unless custom `compare.suffix` is supplied (H-27).
      if (scope.canCompare) {
        const strictHavingDef = uniqueDefName("HavingExprStrict", scope.fullName);
        const strictHavingRef = registerFilterTreeDef(strictHavingDef, stringEnumOrImpossible(scope.havingCols));
        const strictHavingSchema: JsonSchemaObject = {
          type: "array",
          items: strictHavingRef,
          ...(scope.havingCols.length === 0
            ? { maxItems: 0 }
            : policy?.maxWhereClauses !== undefined
              ? { maxItems: policy.maxWhereClauses }
              : {}),
        };
        const strictOrderBySchema = buildOrderBySchema(
          stringEnumOrImpossible(scope.orderByCols),
          scope.orderByCols.length === 0,
          false,
        );
        rules.push({
          if: {
            required: ["compare"],
            properties: {
              compare: { type: "object", required: ["suffix"] },
            },
          },
          then: {},
          else: {
            properties: {
              having: strictHavingSchema,
              orderBy: strictOrderBySchema,
            },
          },
        });
      }
    }

    return rules;
  };

  const unionScope: TableSchemaScope =
    tableScopes.length === 1
      ? tableScopes[0]!
      : {
          fullName: "*",
          hasColumnMeta: tableScopes.length > 0 && tableScopes.every((s) => s.hasColumnMeta),
          selectDims: dedupePreserveOrder(tableScopes.flatMap((s) => s.selectDims)) as string[],
          groupDims: dedupePreserveOrder(tableScopes.flatMap((s) => s.groupDims)) as string[],
          filterDims: dedupePreserveOrder(tableScopes.flatMap((s) => s.filterDims)) as string[],
          declaredMeasures: dedupePreserveOrder(tableScopes.flatMap((s) => s.declaredMeasures)) as string[],
          rollupCols: dedupePreserveOrder(tableScopes.flatMap((s) => s.rollupCols)) as string[],
          allOutputMeasures: dedupePreserveOrder(tableScopes.flatMap((s) => s.allOutputMeasures)) as string[],
          numericOutputMeasures: new Set(tableScopes.flatMap((s) => [...s.numericOutputMeasures])),
          compareCols: dedupePreserveOrder(tableScopes.flatMap((s) => s.compareCols)) as string[],
          allowedTimeCols: dedupePreserveOrder(tableScopes.flatMap((s) => s.allowedTimeCols)) as string[],
          onGroupTimeCols: dedupePreserveOrder(tableScopes.flatMap((s) => s.onGroupTimeCols)) as string[],
          onFilterTimeCols: dedupePreserveOrder(tableScopes.flatMap((s) => s.onFilterTimeCols)) as string[],
          outputTimeCols: dedupePreserveOrder(tableScopes.flatMap((s) => s.outputTimeCols)) as string[],
          havingCols: dedupePreserveOrder(tableScopes.flatMap((s) => s.havingCols)) as string[],
          orderByCols: dedupePreserveOrder(tableScopes.flatMap((s) => s.orderByCols)) as string[],
          canCompare: tableScopes.some((s) => s.canCompare),
          canEmitTotals: tableScopes.some((s) => s.canEmitTotals),
          relDimInfos: new Map(),
          fanoutMeasureInfos: new Map(),
        };

  const topScoped = buildScopedProps(unionScope, "WhereExpr", "HavingExpr", true);

  const recordedAtScalarBranches: readonly JsonSchemaObject[] = [
    { type: "string", format: "date-time" },
    { type: "string", format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
  ];

  const reqProps: Record<string, JsonSchema> = {};
  setProp(reqProps, "from", {
    ...stringEnumOrImpossible(allowedTableNames),
    description: "Target semantic model table (database.table).",
  });
  setProp(reqProps, "select", topScoped["select"]!);
  setProp(reqProps, "by", topScoped["by"]!);
  setProp(reqProps, "measures", topScoped["measures"]!);
  setProp(reqProps, "rollup", topScoped["rollup"]!);
  setProp(reqProps, "where", topScoped["where"]!);
  setProp(reqProps, "having", topScoped["having"]!);
  setProp(reqProps, "last", { type: "string", minLength: 1, description: "Relative lookback duration (e.g. '7d', '24h')." });
  setProp(reqProps, "timeRange", {
    type: "object",
    properties: { from: { type: "string", minLength: 1 }, to: { type: "string", minLength: 1 } },
    required: ["from", "to"],
    additionalProperties: false,
    description: "Inclusive bounded time range on eventTime / on.",
  });
  setProp(reqProps, "every", { type: "string", minLength: 1, description: "Time bucket duration (e.g. '1h', '1d', '1mo')." });
  setProp(reqProps, "on", topScoped["on"]!);
  setProp(reqProps, "tz", { type: "string", minLength: 1, description: "IANA time zone for calendar bucketing." });
  setProp(reqProps, "recordedAt", {
    anyOf: [
      ...recordedAtScalarBranches,
      { type: "object", additionalProperties: { anyOf: recordedAtScalarBranches } },
    ],
    description: "Dual-clock system-recording cutoff (ISO date or date-time, or per-relation map) forwarded to joined as-of relations.",
  });
  setProp(reqProps, "orderBy", topScoped["orderBy"]!);
  setProp(reqProps, "limit", {
    type: "integer",
    minimum: 0,
    ...(policy?.maxLimit !== undefined ? { maximum: policy.maxLimit } : {}),
    description: "Maximum rows returned.",
  });
  setProp(reqProps, "offset", { type: "integer", minimum: 0 });
  setProp(reqProps, "cursor", {
    anyOf: [
      { type: "string", minLength: 1 },
      { type: "object", additionalProperties: true },
    ],
    description: "Keyset pagination cursor (opaque base64url token from Table.nextCursor() or key-value object matching orderBy keys).",
  });
  setProp(reqProps, "totals", { type: "boolean", description: "Append ratio-safe grand totals row." });
  setProp(reqProps, "compare", {
    type: "object",
    properties: { shift: { type: "string", minLength: 1 }, suffix: { type: "string", minLength: 1 } },
    required: ["shift"],
    additionalProperties: false,
    description: "Period-over-period comparison shift.",
  });

  // For multi-table models, scope table-dependent properties and cross-field rules per `from` table via `allOf` + `if`/`then`
  // so tool callers cannot combine table B's columns or measures with table A while preserving root `properties` and per-table `allOf` length.
  const allOfRules: JsonSchemaObject[] =
    tableScopes.length > 1
      ? tableScopes.map((ts) => {
          const whereDef = uniqueDefName("WhereExpr", ts.fullName);
          const havingDef = uniqueDefName("HavingExpr", ts.fullName);
          const thenProps = buildScopedProps(ts, whereDef, havingDef, false);
          const tableCrossRules = buildCrossFieldRules(ts);
          return {
            if: {
              properties: { from: { const: ts.fullName } },
              required: ["from"],
            },
            then: {
              properties: thenProps,
              ...(tableCrossRules.length > 0 ? { allOf: tableCrossRules } : {}),
            },
          };
        })
      : buildCrossFieldRules(tableScopes[0]);

  const parameters: JsonSchemaObject = {
    type: "object",
    [defsKey]: defs,
    properties: reqProps,
    required: ["from"],
    additionalProperties,
    ...(allOfRules.length > 0 ? { allOf: allOfRules } : {}),
  };

  // Build output row schema per allowed table from columnMeta + declared dimensions + cross-relation dims + declared measures + compare outputs.
  const tableRowSchemas: JsonSchemaObject[] = tables.map((tb, idx) => {
    const scope = tableScopes[idx]!;
    const tableHint = modelHints?.get(scope.fullName);
    const props: Record<string, JsonSchema> = {};
    const metaByCol = new Map((tb.columnMeta ?? []).map((cm) => [cm.name, cm]));
    const rollupColSet = new Set(scope.rollupCols);
    const groupKeySet = new Set([...scope.groupDims, ...scope.outputTimeCols]);
    const bucketableTimeSet = new Set(scope.outputTimeCols);

    for (const colName of tb.columns) {
      const cm = metaByCol.get(colName);
      const isAllowedRollupCol = rollupColSet.has(colName);
      const isOutputEventTime = bucketableTimeSet.has(colName);
      const isAllowedDim = !allowDimSet || allowDimSet.has(colName);
      if (!isAllowedDim && !isAllowedRollupCol && !isOutputEventTime) continue;

      const { schema: rawColSchema, dtype } = schemaFromTypeText(
        cm?.typeText ?? "",
        Boolean(cm?.nullable),
        bigintAsString,
        draft,
        cm?.domain,
      );
      let colSchema: JsonSchema = rawColSchema;
      const unwrapped = unwrapSchemaWrappers(dtype);
      const innerDtype = unwrapped.kind === "nullable" ? unwrapSchemaWrappers(unwrapped.inner) : unwrapped;
      if (bucketableTimeSet.has(colName) && innerDtype.kind === "date") {
        colSchema = mergeSchemaBranches(colSchema, { type: "string", format: "date-time" });
      }
      if (scope.canEmitTotals && groupKeySet.has(colName) && isScalarDtype(dtype)) {
        colSchema = makeNullableSchema(colSchema);
      }

      if (isAllowedRollupCol) {
        const rHint = tableHint?.rollupRoles.get(colName);
        if (rHint?.typeText) {
          const { schema: rollupSchema } = schemaFromTypeText(rHint.typeText, rHint.nullable, bigintAsString, draft);
          colSchema = !isAllowedDim && !isOutputEventTime ? rollupSchema : mergeSchemaBranches(colSchema, rollupSchema);
        }
      }

      setProp(props, colName, cm?.comment ? { ...colSchema, description: cm.comment } : colSchema);
    }

    for (const dim of tb.dimensions) {
      if (allowDimSet && !allowDimSet.has(dim.name)) continue;
      if (!(dim.name in props)) {
        const dHint = tableHint?.dimensions.get(dim.name);
        let dSchema: JsonSchema = {};
        if (dHint?.typeText) {
          const built = schemaFromTypeText(dHint.typeText, dHint.nullable, bigintAsString, draft);
          dSchema = built.schema;
          if (scope.canEmitTotals && groupKeySet.has(dim.name) && isScalarDtype(built.dtype)) {
            dSchema = makeNullableSchema(dSchema);
          }
        }
        setProp(props, dim.name, dim.description ? { ...dSchema, description: dim.description } : dSchema);
      }
    }

    // Cross-relation `rel.col` / `rel.dim` columns permitted by policy & maxHops (H-27).
    for (const [relPath, info] of scope.relDimInfos) {
      if (allowDimSet && !allowDimSet.has(relPath)) continue;
      if (relPath in props) continue;
      const targetTb = byFull.get(info.targetTable);
      const targetHint = modelHints?.get(info.targetTable);
      let relSchema: JsonSchema = {};
      let relDtype: ChDtype = { kind: "opaque", text: "" };
      let description: string | undefined;
      if (info.isDim) {
        const dHint = targetHint?.dimensions.get(info.colName);
        const dimMeta = targetTb?.dimensions.find((d) => d.name === info.colName);
        description = dimMeta?.description;
        if (dHint?.typeText) {
          const built = schemaFromTypeText(dHint.typeText, dHint.nullable, bigintAsString, draft);
          relSchema = built.schema;
          relDtype = built.dtype;
        }
      } else {
        const cm = targetTb?.columnMeta?.find((c) => c.name === info.colName);
        description = cm?.comment;
        if (cm?.typeText) {
          const built = schemaFromTypeText(cm.typeText, Boolean(cm.nullable), bigintAsString, draft, cm.domain);
          relSchema = built.schema;
          relDtype = built.dtype;
        }
      }
      if ((info.throughLeft || (scope.canEmitTotals && groupKeySet.has(relPath))) && isScalarDtype(relDtype)) {
        relSchema = makeNullableSchema(relSchema);
      }
      setProp(props, relPath, description ? { ...relSchema, description } : relSchema);
    }

    for (const m of tb.measures) {
      if (allowMeasureSet && !allowMeasureSet.has(m.name)) continue;
      const mHint = tableHint?.measures.get(m.name);
      let mSchema: JsonSchema;
      if (mHint?.typeText) {
        mSchema = schemaFromTypeText(mHint.typeText, mHint.nullable, bigintAsString, draft).schema;
      } else {
        mSchema = { anyOf: [{ type: "number" }, { type: "string" }, { type: "boolean" }, { type: "array" }, { type: "null" }] };
      }
      if (m.description) mSchema = { ...mSchema, description: m.description };
      setProp(props, m.name, m.name in props ? mergeSchemaBranches(props[m.name]!, mSchema) : mSchema);
    }

    for (const [mName, info] of scope.fanoutMeasureInfos) {
      if (allowMeasureSet && !allowMeasureSet.has(mName)) continue;
      const mHint = info.hint;
      let mSchema: JsonSchema;
      if (mHint?.typeText) {
        const parsed = parseDtype(mHint.typeText);
        mSchema = schemaFromTypeText(mHint.typeText, mHint.nullable || isScalarDtype(parsed), bigintAsString, draft).schema;
      } else {
        mSchema = { anyOf: [{ type: "number" }, { type: "string" }, { type: "boolean" }, { type: "array" }, { type: "null" }] };
      }
      if (info.description) mSchema = { ...mSchema, description: info.description };
      setProp(props, mName, mName in props ? mergeSchemaBranches(props[mName]!, mSchema) : mSchema);
    }

    const measurePrevSchemas: JsonSchema[] = [];
    if (scope.canCompare) {
      for (const mName of scope.allOutputMeasures) {
        const mHint = tableHint?.measures.get(mName) ?? scope.fanoutMeasureInfos.get(mName)?.hint ?? tableHint?.rollupRoles.get(mName);
        let prevSchema: JsonSchema;
        if (mHint?.typeText) {
          const parsed = parseDtype(mHint.typeText);
          prevSchema = schemaFromTypeText(mHint.typeText, isScalarDtype(parsed), bigintAsString, draft).schema;
        } else {
          prevSchema = { anyOf: [{ type: "number" }, { type: "string" }, { type: "boolean" }, { type: "array" }, { type: "null" }] };
        }
        measurePrevSchemas.push(prevSchema);
        if (!(`${mName}_prev` in props)) {
          setProp(props, `${mName}_prev`, prevSchema);
        }
        if (scope.numericOutputMeasures.has(mName)) {
          const deltaSchema: JsonSchema = mHint?.deltaTypeText
            ? schemaFromTypeText(mHint.deltaTypeText, true, bigintAsString, draft).schema
            : { anyOf: [{ type: "number" }, { type: "string" }, { type: "null" }] };
          if (!(`${mName}_delta` in props)) {
            setProp(props, `${mName}_delta`, deltaSchema);
          }
          if (!(`${mName}_pct` in props)) {
            setProp(props, `${mName}_pct`, { anyOf: [{ type: "number" }, { type: "null" }] });
          }
        }
      }
    }

    const rowAdditionalProperties: boolean | JsonSchema = additionalProperties
      ? true
      : scope.canCompare && measurePrevSchemas.length > 0
        ? measurePrevSchemas.reduce(mergeSchemaBranches)
        : false;

    return {
      type: "object",
      description: `Output row of ${tb.database}.${tb.table}`,
      properties: props,
      additionalProperties: rowAdditionalProperties,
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

function parseJsonSchemaOptions(options: JsonSchemaOptions = {}): {
  readonly draft: "2020-12" | "draft-07";
  readonly bigintAsString: "unsafe" | "always";
  readonly additionalProperties: boolean;
  readonly $schema: string;
} {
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
  return { draft, bigintAsString, additionalProperties, $schema };
}

/**
 * Derive deterministic, deeply frozen JSON Schemas directly from a `ModelDescription` (L5, L10; decision 0192).
 * Shared by `SemanticModel.toJsonSchema()` and `chdf/io`'s `toJsonSchema(model, options)`.
 */
export function semanticModelToJsonSchema(desc: ModelDescription, options: JsonSchemaOptions = {}): QueryJsonSchema {
  const { draft, bigintAsString, additionalProperties, $schema } = parseJsonSchemaOptions(options);
  const { parameters, row } = buildSemanticModelJsonSchema(desc, {
    ...(options.policy !== undefined ? { policy: options.policy } : {}),
    ...(options.table !== undefined ? { table: options.table } : {}),
    bigintAsString,
    draft,
    additionalProperties,
  });
  return deepFreezeSchema({ $schema, parameters, row });
}

/**
 * Derive deterministic, deeply frozen JSON Schemas for query parameters and result rows (L5, L10).
 * Accepts a `CompiledQuery`, `SealedEntry`, `EndpointSpec`, `Frame`, `Table`, or `SemanticModel` (decision 0176).
 */
export function toJsonSchema(input: JsonSchemaInput, options: JsonSchemaOptions = {}): QueryJsonSchema {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    fail("E-TYPE", "toJsonSchema() expects a CompiledQuery, SealedEntry, EndpointSpec, Frame, Table, or SemanticModel.");
  }
  const { draft, bigintAsString, additionalProperties, $schema } = parseJsonSchemaOptions(options);
  const rec = input as unknown as Record<string, unknown>;

  // SemanticModel -> AnalyticalRequest parameter schema (constrained by optional RequestPolicy) + output row schema.
  if (typeof rec["describe"] === "function" && typeof rec["validateRequest"] === "function" && typeof rec["request"] === "function") {
    if (typeof rec["toJsonSchema"] === "function") {
      return (input as SemanticModel<any, any>).toJsonSchema(options);
    }
    const desc = (input as SemanticModel<any, any>).describe();
    return semanticModelToJsonSchema(desc, options);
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
