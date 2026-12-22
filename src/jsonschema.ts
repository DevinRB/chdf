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
import { parseDtype } from "./dtype.ts";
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

  const whereShorthandValueSchema: JsonSchemaObject = {
    anyOf: [
      { type: "string" },
      { type: "number" },
      { type: "boolean" },
      { type: "null" },
      { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] } },
    ],
  };

  let whereMapSchema: JsonSchemaObject;
  if (filterDims.length) {
    const mapProps: Record<string, JsonSchema> = {};
    for (const dim of filterDims) setProp(mapProps, dim, whereShorthandValueSchema);
    whereMapSchema = {
      type: "object",
      properties: mapProps,
      additionalProperties: false,
      ...(policy?.maxWhereClauses !== undefined ? { maxProperties: policy.maxWhereClauses } : {}),
    };
  } else {
    whereMapSchema = {
      type: "object",
      additionalProperties: whereShorthandValueSchema,
      ...(policy?.maxWhereClauses !== undefined ? { maxProperties: policy.maxWhereClauses } : {}),
    };
  }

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
    anyOf: [
      {
        type: "array",
        items: buildFilterTreeSchema(filterDims),
        ...(policy?.maxWhereClauses !== undefined ? { maxItems: policy.maxWhereClauses } : {}),
      },
      whereMapSchema,
    ],
    description: "Pre-aggregation row filter predicates (clause array or equality-map shorthand).",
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
