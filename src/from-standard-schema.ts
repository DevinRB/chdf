// Zero-dependency Standard JSON Schema v1 / JSON Schema -> chdf `TypeSpec` record converter (L10, ADR 0243).
// Shared by `@chdf/chdf`'s `fromStandardSchema(schema, options?)` and `@chdf/chdf/sources`.

import type { FromStandardSchemaSpecOptions, SchemaSpec } from "../spec/contracts.ts";
import { fail } from "./errors.ts";
import { attachTypeStandardSchema, tryStandardJsonSchema } from "./standard-schema.ts";
import { enumOf, t, type TypeSpecImpl } from "./types.ts";

const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CLICKHOUSE_NON_NULLABLE_KINDS = /* @__PURE__ */ new Set(["array", "map", "tuple", "json", "opaque"]);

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
    if (!SAFE_IDENT.test(k) || seen.has(k)) return t.JSON;
    seen.add(k);
    record[k] = v;
  }
  return (t.Tuple as unknown as (shape: Record<string, TypeSpecImpl>) => TypeSpecImpl)(record);
}

export function convertJsonSchemaField(raw: unknown, objectsAsJson: boolean): TypeSpecImpl {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return t.JSON;
  const node = raw as Record<string, unknown>;
  let isNullable = false;

  const unionList = Array.isArray(node["anyOf"])
    ? (node["anyOf"] as unknown[])
    : Array.isArray(node["oneOf"])
      ? (node["oneOf"] as unknown[])
      : undefined;
  if (unionList && unionList.length > 0) {
    const nonNull = unionList.filter((item) => {
      if (item && typeof item === "object" && (item as Record<string, unknown>)["type"] === "null") {
        isNullable = true;
        return false;
      }
      return true;
    });
    if (nonNull.length === 1) {
      const inner = convertJsonSchemaField(nonNull[0], objectsAsJson);
      return isNullable ? wrapNullableSpec(inner) : inner;
    }
    if (nonNull.length > 1) {
      const types = new Set(nonNull.map((item) => (item && typeof item === "object" ? (item as Record<string, unknown>)["type"] : undefined)));
      if (types.size === 1 && types.has("string")) return isNullable ? wrapNullableSpec(t.String) : t.String;
      if (types.size === 1 && types.has("integer")) return isNullable ? wrapNullableSpec(t.Int64) : t.Int64;
      if ([...types].every((ty) => ty === "integer" || ty === "number")) return isNullable ? wrapNullableSpec(t.Float64) : t.Float64;
      return t.JSON;
    }
    return wrapNullableSpec(t.String);
  }

  if (Array.isArray(node["enum"])) {
    const vals = node["enum"] as unknown[];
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

  if ("const" in node) {
    const lit = literalSpecOf(node["const"]);
    return lit.nullable ? wrapNullableSpec(lit.spec) : lit.spec;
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
      const itemSpec = node["items"] ? convertJsonSchemaField(node["items"], objectsAsJson) : t.String;
      spec = t.Array(itemSpec as never);
      break;
    }
    case "object": {
      const props = node["properties"];
      if (props && typeof props === "object" && !Array.isArray(props) && Object.keys(props).length > 0) {
        const reqSet = new Set(Array.isArray(node["required"]) ? (node["required"] as unknown[]).filter((k): k is string => typeof k === "string") : []);
        const entries = Object.entries(props as Record<string, unknown>).map(([k, v]) => {
          const inner = convertJsonSchemaField(v, objectsAsJson);
          return [k, reqSet.has(k) ? inner : wrapNullableSpec(inner)] as const;
        });
        spec = tupleOrJsonObject(entries, objectsAsJson, isNullable);
      } else if (node["additionalProperties"] && typeof node["additionalProperties"] === "object") {
        spec = t.Map(t.String, convertJsonSchemaField(node["additionalProperties"], objectsAsJson) as never);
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
          const inner = convertJsonSchemaField(v, objectsAsJson);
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
  const props = stdJson["properties"];
  if (!props || typeof props !== "object" || Array.isArray(props) || Object.keys(props).length === 0) {
    fail("E-TYPE", "fromStandardSchema() object JSON Schema must define a non-empty `properties` map.");
  }
  const reqSet = new Set(
    Array.isArray(stdJson["required"])
      ? (stdJson["required"] as unknown[]).filter((k): k is string => typeof k === "string")
      : [],
  );
  const cols: Record<string, TypeSpecImpl> = {};
  for (const [k, v] of Object.entries(props as Record<string, unknown>)) {
    const inner = convertJsonSchemaField(v, objectsAsJson);
    cols[k] = attachTypeStandardSchema(reqSet.has(k) ? inner : wrapNullableSpec(inner));
  }
  return Object.freeze(cols) as unknown as SchemaSpec;
}
