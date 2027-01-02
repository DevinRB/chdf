// Zero-dependency Standard JSON Schema v1 / JSON Schema -> chdf `TypeSpec` record converter (L10, ADR 0243).
// Shared by `@chdf/chdf`'s `fromStandardSchema(schema, options?)` and `@chdf/chdf/sources`.

import type { FromStandardSchemaSpecOptions, SchemaSpec } from "../spec/contracts.ts";
import { fail } from "./errors.ts";
import { attachTypeStandardSchema, tryStandardJsonSchema } from "./standard-schema.ts";
import { enumOf, t, type TypeSpecImpl } from "./types.ts";

const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
const CLICKHOUSE_NON_NULLABLE_KINDS = /* @__PURE__ */ new Set(["array", "map", "tuple", "json", "geo", "opaque"]);

export function wrapNullableSpec(spec: TypeSpecImpl): TypeSpecImpl {
  if (spec.rt.nullable || CLICKHOUSE_NON_NULLABLE_KINDS.has(spec.rt.kind)) return spec;
  return t.Nullable(spec as never) as unknown as TypeSpecImpl;
}

export function enumSpecFromStrings(labels: readonly string[]): TypeSpecImpl {
  const unique = [...new Set(labels)];
  if (!unique.length) return t.String;
  const bits: 8 | 16 = unique.length <= 127 ? 8 : 16;
  return enumOf(unique.map((label, i) => [label, i + 1] as const), bits);
}

export function literalSpecOf(value: unknown): { readonly spec: TypeSpecImpl; readonly nullable: boolean } {
  if (value === null || value === undefined) return { spec: t.String, nullable: true };
  if (typeof value === "boolean") return { spec: t.Bool, nullable: false };
  if (typeof value === "bigint") return { spec: t.Int64, nullable: false };
  if (typeof value === "number") return { spec: Number.isInteger(value) ? t.Int64 : t.Float64, nullable: false };
  if (value instanceof Date) return { spec: t.DateTime64(3, "UTC"), nullable: false };
  return { spec: t.String, nullable: false };
}

export function tupleOrJsonObject(
  fields: readonly (readonly [string, TypeSpecImpl])[],
  objectsAsJson: boolean,
  isNullable: boolean,
): TypeSpecImpl {
  if (objectsAsJson || isNullable || !fields.length) return t.JSON;
  const seen = new Set<string>();
  const record: Record<string, TypeSpecImpl> = Object.create(null) as Record<string, TypeSpecImpl>;
  for (const [k, v] of fields) {
    if (FORBIDDEN_KEYS.has(k) || !SAFE_IDENT.test(k) || seen.has(k)) return t.JSON;
    seen.add(k);
    record[k] = v;
  }
  return (t.Tuple as unknown as (shape: Record<string, TypeSpecImpl>) => TypeSpecImpl)(record);
}

function resolveRefNode(
  ref: string,
  root: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!root) return undefined;
  let bagName: "$defs" | "definitions";
  let key: string;
  if (ref.startsWith("#/$defs/")) {
    bagName = "$defs";
    key = ref.slice("#/$defs/".length);
  } else if (ref.startsWith("#/definitions/")) {
    bagName = "definitions";
    key = ref.slice("#/definitions/".length);
  } else {
    return undefined;
  }
  if (!key || FORBIDDEN_KEYS.has(key)) return undefined;
  const bag = root[bagName];
  if (!bag || typeof bag !== "object" || Array.isArray(bag)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(bag, key)) return undefined;
  const target = (bag as Record<string, unknown>)[key];
  return target && typeof target === "object" && !Array.isArray(target) ? (target as Record<string, unknown>) : undefined;
}

function derefShallow(
  raw: unknown,
  root: Record<string, unknown> | undefined,
  seenRefs: Set<string>,
): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  let cur = raw as Record<string, unknown>;
  const localSeen = new Set<string>();
  while (typeof cur["$ref"] === "string") {
    const ref = cur["$ref"];
    if (seenRefs.has(ref) || localSeen.has(ref)) return undefined;
    const target = resolveRefNode(ref, root);
    if (!target) return undefined;
    localSeen.add(ref);
    cur = target;
  }
  return cur;
}

function isNullSchema(
  raw: unknown,
  root: Record<string, unknown> | undefined,
  seenRefs: Set<string>,
): boolean {
  const n = derefShallow(raw, root, seenRefs);
  if (!n) return false;
  return n["type"] === "null" || ("const" in n && n["const"] === null);
}

function convertEnumValues(vals: readonly unknown[], baseNullable: boolean): TypeSpecImpl {
  let isNullable = baseNullable;
  if (vals.some((v) => v === null)) isNullable = true;
  const nonNull = vals.filter((v) => v !== null);
  let inner: TypeSpecImpl;
  if (nonNull.length && nonNull.every((v) => typeof v === "string")) {
    inner = enumSpecFromStrings(nonNull as string[]);
  } else if (nonNull.length && nonNull.every((v) => typeof v === "boolean")) {
    inner = t.Bool;
  } else if (nonNull.length && nonNull.every((v) => typeof v === "number" && Number.isInteger(v))) {
    inner = t.Int64;
  } else if (nonNull.length && nonNull.every((v) => typeof v === "number")) {
    inner = t.Float64;
  } else {
    inner = t.String;
  }
  return isNullable ? wrapNullableSpec(inner) : inner;
}

export function extractObjectProperties(
  node: Record<string, unknown>,
  root: Record<string, unknown> | undefined,
  seenRefs: Set<string>,
): { readonly props: Record<string, unknown>; readonly required: Set<string> } | undefined {
  const resolved = derefShallow(node, root, seenRefs);
  if (!resolved) return undefined;
  const props: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const required = new Set<string>();
  let found = false;

  const absorb = (obj: Record<string, unknown>): void => {
    if (obj["properties"] && typeof obj["properties"] === "object" && !Array.isArray(obj["properties"])) {
      for (const [k, v] of Object.entries(obj["properties"] as Record<string, unknown>)) {
        if (FORBIDDEN_KEYS.has(k)) {
          fail("E-NAME", `fromStandardSchema() forbids property name ${JSON.stringify(k)}.`);
        }
        props[k] = v;
        found = true;
      }
    }
    if (Array.isArray(obj["required"])) {
      for (const k of obj["required"]) {
        if (typeof k === "string") required.add(k);
      }
    }
    if (Array.isArray(obj["allOf"])) {
      for (const br of obj["allOf"]) {
        const sub = derefShallow(br, root, seenRefs);
        if (sub) absorb(sub);
      }
    }
  };

  absorb(resolved);
  return found ? { props, required } : undefined;
}

export function convertJsonSchemaField(
  raw: unknown,
  objectsAsJson: boolean,
  root?: Record<string, unknown>,
  seenRefs: Set<string> = new Set(),
): TypeSpecImpl {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return t.JSON;
  const node = raw as Record<string, unknown>;
  const rootObj = root ?? node;
  let isNullable = node["nullable"] === true;

  if (typeof node["$ref"] === "string") {
    const ref = node["$ref"];
    if (seenRefs.has(ref)) return t.JSON;
    const target = resolveRefNode(ref, rootObj);
    if (!target) return t.JSON;
    seenRefs.add(ref);
    try {
      const inner = convertJsonSchemaField(target, objectsAsJson, rootObj, seenRefs);
      return isNullable ? wrapNullableSpec(inner) : inner;
    } finally {
      seenRefs.delete(ref);
    }
  }

  if (Array.isArray(node["allOf"]) && node["allOf"].length > 0) {
    const mergedObj = extractObjectProperties(node, rootObj, seenRefs);
    if (mergedObj) {
      const entries = Object.entries(mergedObj.props).map(([k, v]) => {
        const inner = convertJsonSchemaField(v, objectsAsJson, rootObj, seenRefs);
        return [k, mergedObj.required.has(k) ? inner : wrapNullableSpec(inner)] as const;
      });
      const spec = tupleOrJsonObject(entries, objectsAsJson, isNullable);
      return isNullable ? wrapNullableSpec(spec) : spec;
    }
    const specs: TypeSpecImpl[] = [];
    for (const br of node["allOf"]) {
      if (br && typeof br === "object" && !Array.isArray(br)) {
        const brRec = br as Record<string, unknown>;
        if (brRec["nullable"] === true) isNullable = true;
        if ("type" in brRec || "$ref" in brRec || "anyOf" in brRec || "oneOf" in brRec || "allOf" in brRec || "enum" in brRec || "const" in brRec || "properties" in brRec) {
          specs.push(convertJsonSchemaField(brRec, objectsAsJson, rootObj, seenRefs));
        }
      }
    }
    if (specs.length === 1) {
      return isNullable ? wrapNullableSpec(specs[0]!) : specs[0]!;
    }
    if (specs.length > 1) {
      const texts = new Set(specs.map((s) => s.text));
      if (texts.size === 1) return isNullable ? wrapNullableSpec(specs[0]!) : specs[0]!;
    }
    return t.JSON;
  }

  const unionList = Array.isArray(node["anyOf"])
    ? (node["anyOf"] as unknown[])
    : Array.isArray(node["oneOf"])
      ? (node["oneOf"] as unknown[])
      : undefined;
  if (unionList && unionList.length > 0) {
    const nonNull = unionList.filter((item) => {
      if (isNullSchema(item, rootObj, seenRefs)) {
        isNullable = true;
        return false;
      }
      return true;
    });
    if (nonNull.length === 1) {
      const inner = convertJsonSchemaField(nonNull[0], objectsAsJson, rootObj, seenRefs);
      return isNullable ? wrapNullableSpec(inner) : inner;
    }
    if (nonNull.length > 1) {
      const resolvedBranches = nonNull.map((item) => derefShallow(item, rootObj, seenRefs));
      // Zod v4 `{ const }` literal unions (e.g. `anyOf: [{ const: "a" }, { const: "b" }]`).
      if (resolvedBranches.every((b) => b !== undefined && "const" in b)) {
        return convertEnumValues(resolvedBranches.map((b) => b!["const"]), isNullable);
      }
      // chdf 64-bit+ integer input schema: `anyOf: [{ type: "integer", ... }, { type: "string", pattern: "^-?\\d+$" | "^\\d+$" }]`.
      if (resolvedBranches.length === 2 && resolvedBranches[0] && resolvedBranches[1]) {
        const intBr = resolvedBranches.find((b) => b!["type"] === "integer");
        const strBr = resolvedBranches.find((b) => b!["type"] === "string");
        if (intBr && strBr && (strBr["pattern"] === "^-?\\d+$" || strBr["pattern"] === "^\\d+$")) {
          const isUnsigned = strBr["pattern"] === "^\\d+$" || intBr["minimum"] === 0;
          const intSpec = isUnsigned ? t.UInt64 : t.Int64;
          return isNullable ? wrapNullableSpec(intSpec) : intSpec;
        }
      }
      const types = new Set(resolvedBranches.map((b) => b?.["type"]));
      if (types.size === 1 && types.has("string")) return isNullable ? wrapNullableSpec(t.String) : t.String;
      if (types.size === 1 && types.has("integer")) return isNullable ? wrapNullableSpec(t.Int64) : t.Int64;
      if ([...types].every((ty) => ty === "integer" || ty === "number")) return isNullable ? wrapNullableSpec(t.Float64) : t.Float64;
      return t.JSON;
    }
    return wrapNullableSpec(t.String);
  }

  if (Array.isArray(node["enum"])) {
    return convertEnumValues(node["enum"] as unknown[], isNullable);
  }

  if ("const" in node) {
    const lit = literalSpecOf(node["const"]);
    return lit.nullable || isNullable ? wrapNullableSpec(lit.spec) : lit.spec;
  }

  let ty = node["type"];
  if (Array.isArray(ty)) {
    const list = ty.filter((item): item is string => typeof item === "string");
    if (list.includes("null")) isNullable = true;
    const rest = list.filter((item) => item !== "null");
    if (rest.length === 1) ty = rest[0];
    else if (rest.length === 2 && rest.includes("integer") && rest.includes("number")) ty = "number";
    else return t.JSON;
  }

  let spec: TypeSpecImpl;
  switch (ty) {
    case "string": {
      const fmt = node["format"];
      if (fmt === "date") spec = t.Date32;
      else if (fmt === "date-time") spec = t.DateTime64(3, "UTC");
      else if (fmt === "uuid") spec = t.UUID;
      else if (fmt === "ipv4") spec = t.IPv4;
      else if (fmt === "ipv6") spec = t.IPv6;
      else spec = t.String;
      break;
    }
    case "integer":
      spec = t.Int64;
      break;
    case "number":
      spec = t.Float64;
      break;
    case "boolean":
      spec = t.Bool;
      break;
    case "array": {
      // Draft 2020-12 `prefixItems` or Draft-07 tuple `items: [...]` -> ClickHouse `Tuple(...)`.
      const tupleItems = Array.isArray(node["prefixItems"]) && node["prefixItems"].length > 0
        ? (node["prefixItems"] as unknown[])
        : Array.isArray(node["items"]) && node["items"].length > 0
          ? (node["items"] as unknown[])
          : undefined;
      if (tupleItems) {
        const elemSpecs = tupleItems.map((el) => convertJsonSchemaField(el, objectsAsJson, rootObj, seenRefs));
        spec = (t.Tuple as unknown as (...items: TypeSpecImpl[]) => TypeSpecImpl)(...elemSpecs);
      } else {
        const rawItems = node["items"];
        const itemSpec = rawItems && typeof rawItems === "object" && !Array.isArray(rawItems)
          ? convertJsonSchemaField(rawItems, objectsAsJson, rootObj, seenRefs)
          : t.String;
        spec = t.Array(itemSpec as never);
      }
      break;
    }
    case "object": {
      const props = node["properties"];
      if (props && typeof props === "object" && !Array.isArray(props) && Object.keys(props).length > 0) {
        const reqSet = new Set(Array.isArray(node["required"]) ? (node["required"] as unknown[]).filter((k): k is string => typeof k === "string") : []);
        const entries = Object.entries(props as Record<string, unknown>).map(([k, v]) => {
          if (FORBIDDEN_KEYS.has(k)) {
            fail("E-NAME", `fromStandardSchema() forbids property name ${JSON.stringify(k)}.`);
          }
          const inner = convertJsonSchemaField(v, objectsAsJson, rootObj, seenRefs);
          return [k, reqSet.has(k) ? inner : wrapNullableSpec(inner)] as const;
        });
        spec = tupleOrJsonObject(entries, objectsAsJson, isNullable);
      } else if (node["additionalProperties"] && typeof node["additionalProperties"] === "object") {
        spec = t.Map(t.String, convertJsonSchemaField(node["additionalProperties"], objectsAsJson, rootObj, seenRefs) as never);
      } else {
        spec = t.JSON;
      }
      break;
    }
    case "null":
      return wrapNullableSpec(t.String);
    default:
      if (node["properties"] && typeof node["properties"] === "object" && !Array.isArray(node["properties"])) {
        const reqSet = new Set(Array.isArray(node["required"]) ? (node["required"] as unknown[]).filter((k): k is string => typeof k === "string") : []);
        const entries = Object.entries(node["properties"] as Record<string, unknown>).map(([k, v]) => {
          if (FORBIDDEN_KEYS.has(k)) {
            fail("E-NAME", `fromStandardSchema() forbids property name ${JSON.stringify(k)}.`);
          }
          const inner = convertJsonSchemaField(v, objectsAsJson, rootObj, seenRefs);
          return [k, reqSet.has(k) ? inner : wrapNullableSpec(inner)] as const;
        });
        spec = tupleOrJsonObject(entries, objectsAsJson, isNullable);
      } else {
        spec = t.JSON;
      }
      break;
  }
  return isNullable ? wrapNullableSpec(spec) : spec;
}

/**
 * Convert a Standard Schema v1.1 (`StandardJSONSchemaV1`) object into a frozen `SchemaSpec` record
 * mapping field names to chdf `TypeSpec` descriptors (`@chdf/chdf`, L10, ADR 0243).
 */
export function fromStandardSchemaSpec(
  schema: unknown,
  options: FromStandardSchemaSpecOptions = {},
): SchemaSpec {
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    fail("E-TYPE", "fromStandardSchema() options must be a plain object.");
  }
  const ioPref = options?.io ?? "output";
  if (ioPref !== "input" && ioPref !== "output") {
    fail("E-TYPE", `fromStandardSchema() \`io\` must be "input" or "output", got ${JSON.stringify(ioPref)}.`);
  }
  const objectsAsJson = options?.objectsAsJson ?? false;
  if (typeof objectsAsJson !== "boolean") {
    fail("E-TYPE", "fromStandardSchema() `objectsAsJson` must be a boolean.");
  }
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    fail("E-TYPE", "fromStandardSchema() requires a Standard Schema v1.1 object implementing ~standard.jsonSchema.");
  }
  const stdJson = tryStandardJsonSchema(schema as Record<string, unknown>, ioPref);
  if (!stdJson) {
    fail("E-TYPE", "fromStandardSchema() requires a schema exposing ~standard.jsonSchema.input() or .output().", {
      suggestion: "Pass a Standard JSON Schema v1 object (e.g. Zod v4, Valibot v1 with toJsonSchema, or a chdf DefinedTable).",
    });
  }
  const extracted = extractObjectProperties(stdJson, stdJson, new Set());
  if (!extracted || Object.keys(extracted.props).length === 0) {
    fail("E-TYPE", "fromStandardSchema() object JSON Schema must define a non-empty `properties` map.");
  }
  const cols: Record<string, TypeSpecImpl> = Object.create(null) as Record<string, TypeSpecImpl>;
  for (const [k, v] of Object.entries(extracted.props)) {
    if (FORBIDDEN_KEYS.has(k)) {
      fail("E-NAME", `fromStandardSchema() forbids column name ${JSON.stringify(k)}.`);
    }
    const inner = convertJsonSchemaField(v, objectsAsJson, stdJson);
    cols[k] = attachTypeStandardSchema(extracted.required.has(k) ? inner : wrapNullableSpec(inner));
  }
  return Object.freeze(cols) as unknown as SchemaSpec;
}
