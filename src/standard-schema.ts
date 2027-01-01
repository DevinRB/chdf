// Zero-dependency Standard Schema v1.1 + Standard JSON Schema v1 helpers (L10, ADR 0243).
// Depends ONLY on `./dtype.ts` and `./errors.ts` — zero compiler, Arrow, Node, or `types.ts` imports.

import type {
  ChDtype,
  StandardJsonSchemaOptions,
  StandardJsonSchemaTarget,
  StandardSchemaV1Issue,
  StandardSchemaV1Props,
  StandardSchemaV1Result,
} from "../spec/contracts.ts";
import {
  canonicalIpv6,
  civilDate,
  daysFromCivil,
  geoWireDtype,
  IPV4_RE,
  isDateValue,
  isDecimalValue,
  isInstantValue,
  parseDtype,
} from "./dtype.ts";
import { fail } from "./errors.ts";
import type { RType } from "./types.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/;
const DEC_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_MIN = -9_007_199_254_740_991;
const SAFE_MAX = 9_007_199_254_740_991;
const FORBIDDEN = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const p: unknown = Object.getPrototypeOf(v);
  return p === null || Object.getPrototypeOf(p) === null;
};

const push = (issues: StandardSchemaV1Issue[], message: string, path?: readonly PropertyKey[]): void => {
  issues.push(path && path.length ? { message, path } : { message });
};

const childPath = (path: readonly PropertyKey[] | undefined, key: PropertyKey): readonly PropertyKey[] =>
  path ? [...path, key] : [key];

/** Validate a Standard JSON Schema v1 target option (`"draft-2020-12"`, `"draft-07"`, `"openapi-3.0"`). */
export function checkJsonSchemaTarget(opts: unknown): "draft-2020-12" | "draft-07" | "openapi-3.0" {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
    fail("E-TYPE", "Standard JSON Schema converter expects an options object with { target }.");
  }
  const target: unknown = (opts as StandardJsonSchemaOptions).target;
  if (target === "draft-2020-12" || target === "draft-07" || target === "openapi-3.0") return target;
  return fail("E-TYPE", `Unsupported JSON Schema target ${JSON.stringify(target)}.`, {
    suggestion: 'Use "draft-2020-12", "draft-07", or "openapi-3.0".',
  });
}

function toOpenApi30(node: unknown): unknown {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(toOpenApi30);
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (Array.isArray(src["anyOf"])) {
    const branches = src["anyOf"] as Record<string, unknown>[];
    const nonNull = branches.filter((b) => !(b && typeof b === "object" && b["type"] === "null"));
    if (nonNull.length < branches.length && nonNull.length === 1 && !nonNull[0]!["anyOf"]) {
      const converted = toOpenApi30(nonNull[0]!) as Record<string, unknown>;
      Object.assign(out, converted, { nullable: true });
      for (const k of Object.keys(src)) {
        if (k === "$schema" || k === "anyOf") continue;
        out[k] = toOpenApi30(src[k]);
      }
      return out;
    }
  }
  for (const k of Object.keys(src)) {
    if (k === "$schema") continue;
    if (k === "prefixItems" && Array.isArray(src[k])) {
      out["items"] = {};
      continue;
    }
    out[k] = toOpenApi30(src[k]);
  }
  return out;
}

/** Rewrite a JSON Schema object for the requested Standard JSON Schema v1 target. */
export function adaptSchemaForTarget(
  schema: Record<string, unknown>,
  target: StandardJsonSchemaTarget,
): Record<string, unknown> {
  if (target === "openapi-3.0") return toOpenApi30(schema) as Record<string, unknown>;
  return schema;
}

/** Compact `ChDtype` -> JSON Schema converter shared by `TypeSpec`, `DefinedTable`, and `SealedClient.paramSchema()`. */
export function dtypeToStandardJsonSchema(
  dtype: ChDtype,
  mode: "param" | "row",
  io: "input" | "output",
  target: "draft-2020-12" | "draft-07" | "openapi-3.0",
): Record<string, unknown> {
  let cur = dtype;
  while (cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") cur = cur.inner;
  if (cur.kind === "nullable") {
    const inner = dtypeToStandardJsonSchema(cur.inner, mode, io, target);
    if (!Object.keys(inner).length) return {};
    if (target === "openapi-3.0" && !inner["anyOf"]) return { ...inner, nullable: true };
    if (Array.isArray(inner["anyOf"])) {
      return (inner["anyOf"] as Record<string, unknown>[]).some((b) => b["type"] === "null")
        ? inner
        : { anyOf: [...(inner["anyOf"] as unknown[]), { type: "null" }] };
    }
    return { anyOf: [inner, { type: "null" }] };
  }
  switch (cur.kind) {
    case "bool":
      return mode === "param" ? { type: "boolean", enum: [true, false] } : { type: "boolean" };
    case "int": {
      if (cur.bits <= 32) {
        const half = 2 ** (cur.bits - (cur.signed ? 1 : 0));
        return { type: "integer", minimum: cur.signed ? -half : 0, maximum: cur.signed ? half - 1 : 2 ** cur.bits - 1 };
      }
      const pattern = cur.signed ? "^-?\\d+$" : "^\\d+$";
      if (io === "output" || mode === "param") return { type: "string", pattern };
      return { anyOf: [{ type: "integer", minimum: cur.signed ? SAFE_MIN : 0, maximum: SAFE_MAX }, { type: "string", pattern }] };
    }
    case "decimal":
      return { type: "string", pattern: cur.scale === 0 ? "^-?\\d+$" : `^-?\\d+(?:\\.\\d{1,${cur.scale}})?$` };
    case "float":
      return { type: "number" };
    case "string":
      return cur.fixed !== undefined ? { type: "string", maxLength: cur.fixed } : { type: "string" };
    case "date":
      return { type: "string", format: "date", pattern: cur.wide ? "^-?\\d{4,6}-\\d{2}-\\d{2}$" : "^\\d{4}-\\d{2}-\\d{2}$" };
    case "datetime":
    case "datetime64":
      return { type: "string", format: "date-time" };
    case "enum":
      return { type: "string", enum: cur.members.map(([l]) => l) };
    case "uuid":
      return { type: "string", format: "uuid" };
    case "ipv4":
      return { type: "string", format: "ipv4" };
    case "ipv6":
      return { type: "string", format: "ipv6" };
    case "array":
      return { type: "array", items: dtypeToStandardJsonSchema(cur.item, mode, io, target) };
    case "map":
      return { type: "object", additionalProperties: dtypeToStandardJsonSchema(cur.value, mode, io, target) };
    case "tuple": {
      const hasNames = cur.elements.length > 0 && cur.elements.every((e) => typeof e.name === "string");
      if (hasNames) {
        const properties: Record<string, unknown> = {};
        const required: string[] = [];
        for (const el of cur.elements) {
          properties[el.name!] = dtypeToStandardJsonSchema(el.dtype, mode, io, target);
          required.push(el.name!);
        }
        return { type: "object", properties, required, additionalProperties: false };
      }
      const elems = cur.elements.map((e) => dtypeToStandardJsonSchema(e.dtype, mode, io, target));
      if (!elems.length) return { type: "array", minItems: 0, maxItems: 0 };
      if (target === "draft-2020-12") {
        return { type: "array", prefixItems: elems, items: false, minItems: elems.length, maxItems: elems.length };
      }
      if (target === "draft-07") {
        return { type: "array", items: elems, additionalItems: false, minItems: elems.length, maxItems: elems.length };
      }
      return { type: "array", items: {}, minItems: elems.length, maxItems: elems.length };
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
      return dtypeToStandardJsonSchema(geoWireDtype(cur.geo), mode, io, target);
    }
    case "json":
      return { type: "object" };
    case "opaque":
      return cur.text === "JSON" || /^JSON\(/.test(cur.text) ? { type: "object" } : {};
  }
}

/** Validate a JS runtime value against an `RType`, pushing Standard Schema issues instead of throwing. */
export function validateRTypeValue(
  rt: RType,
  value: unknown,
  issues: StandardSchemaV1Issue[],
  path?: readonly PropertyKey[],
): void {
  if (value === null) {
    if (!rt.nullable && rt.kind !== "any" && !(rt.kind === "geo" && rt.geo === "Geometry")) push(issues, `Expected non-null ${rt.text || rt.kind}.`, path);
    return;
  }
  switch (rt.kind) {
    case "any":
    case "opaque":
      return;
    case "bool":
      if (typeof value !== "boolean") push(issues, `Expected boolean, got ${typeof value}.`, path);
      return;
    case "int":
    case "h3": {
      let n: bigint;
      if (typeof value === "bigint") n = value;
      else if (typeof value === "number" && Number.isSafeInteger(value)) n = BigInt(value);
      else return push(issues, `Expected integer for ${rt.text}.`, path);
      const bits = rt.bits ?? 64;
      const limit = 1n << BigInt(bits - (rt.signed ? 1 : 0));
      const lo = rt.signed ? -limit : 0n;
      const hi = rt.signed ? limit - 1n : (1n << BigInt(bits)) - 1n;
      if (n < lo || n > hi) push(issues, `${n} is out of range for ${rt.text}.`, path);
      return;
    }
    case "float":
      if (typeof value !== "number") push(issues, `Expected number for ${rt.text}.`, path);
      return;
    case "decimal": {
      if (isDecimalValue(value)) {
        if (rt.scale !== undefined && value.scale > rt.scale) push(issues, `Decimal scale exceeds ${rt.text}.`, path);
        return;
      }
      if (typeof value === "bigint" || (typeof value === "number" && Number.isSafeInteger(value))) return;
      if (typeof value !== "string" || !DEC_RE.test(value)) return push(issues, `Expected exact decimal for ${rt.text}.`, path);
      const [, frac = ""] = (value.startsWith("-") ? value.slice(1) : value).split(".");
      if (rt.scale !== undefined && frac.replace(/0+$/, "").length > rt.scale) {
        push(issues, `${value} exceeds scale of ${rt.text}.`, path);
      }
      return;
    }
    case "string": {
      if (typeof value !== "string") return push(issues, `Expected string, got ${typeof value}.`, path);
      const m = /^FixedString\((\d+)\)$/.exec(rt.text);
      if (m && new TextEncoder().encode(value).length > Number(m[1])) {
        push(issues, `Value exceeds ${rt.text} byte length.`, path);
      }
      return;
    }
    case "enum":
      if (typeof value !== "string" || !(rt.labels ?? []).includes(value)) {
        push(issues, `Expected one of ${(rt.labels ?? []).join(", ")}.`, path);
      }
      return;
    case "date": {
      if (isDateValue(value)) return;
      if (value instanceof Date) {
        const ms = value.getTime();
        if (!Number.isFinite(ms) || BigInt(ms) % 86_400_000n !== 0n) push(issues, `Expected UTC midnight Date for ${rt.text}.`, path);
        return;
      }
      const m = typeof value === "string" ? DATE_RE.exec(value) : null;
      if (!m) return push(issues, `Expected YYYY-MM-DD, Date, or DateValue for ${rt.text}.`, path);
      const y = BigInt(m[1]!), mo = BigInt(m[2]!), da = BigInt(m[3]!);
      const c = civilDate(daysFromCivil(y, mo, da));
      if (c.year !== y || c.month !== mo || c.day !== da) push(issues, `Invalid calendar date ${JSON.stringify(value)}.`, path);
      return;
    }
    case "time":
      if (isInstantValue(value)) return;
      if (value instanceof Date) {
        if (!Number.isFinite(value.getTime())) push(issues, `Invalid Date for ${rt.text}.`, path);
        return;
      }
      if (typeof value !== "string" || !ISO_RE.test(value)) {
        push(issues, `Expected ISO-8601 instant, Date, or InstantValue for ${rt.text}.`, path);
      }
      return;
    case "uuid":
      if (typeof value !== "string" || !UUID_RE.test(value)) push(issues, `Invalid UUID.`, path);
      return;
    case "ip":
      if (typeof value !== "string" || (rt.text === "IPv4" ? !IPV4_RE.test(value) : canonicalIpv6(value) === undefined)) {
        push(issues, `Invalid ${rt.text} address.`, path);
      }
      return;
    case "geo": {
      const geo = rt.geo ?? rt.text;
      if (geo === "Geometry") {
        if (!isPlain(value) || typeof value["type"] !== "string" || !Array.isArray(value["coordinates"])) {
          push(issues, `Expected Geometry object { type, coordinates } or null.`, path);
        }
        return;
      }
      if (!Array.isArray(value)) push(issues, `Expected array coordinates for ${geo}.`, path);
      return;
    }
    case "array":
      if (!Array.isArray(value)) return push(issues, `Expected array for ${rt.text}.`, path);
      if (rt.item) for (let i = 0; i < value.length; i++) validateRTypeValue(rt.item, value[i], issues, childPath(path, i));
      return;
    case "map": {
      if (value instanceof Map) {
        for (const [k, v] of value.entries()) {
          if (rt.key) validateRTypeValue(rt.key, k, issues, childPath(path, String(k)));
          if (rt.item) validateRTypeValue(rt.item, v, issues, childPath(path, String(k)));
        }
        return;
      }
      if (!isPlain(value)) return push(issues, `Expected Map or plain object for ${rt.text}.`, path);
      for (const [k, v] of Object.entries(value)) {
        if (rt.key) validateRTypeValue(rt.key, k, issues, childPath(path, k));
        if (rt.item) validateRTypeValue(rt.item, v, issues, childPath(path, k));
      }
      return;
    }
    case "tuple": {
      const elems = rt.elements ?? [];
      if (rt.elementNames && isPlain(value)) {
        for (let i = 0; i < elems.length; i++) {
          const name = rt.elementNames[i]!;
          if (!(name in value)) push(issues, `Missing tuple field "${name}".`, childPath(path, name));
          else validateRTypeValue(elems[i]!, value[name], issues, childPath(path, name));
        }
        return;
      }
      if (!Array.isArray(value) || value.length !== elems.length) {
        return push(issues, `Expected tuple of length ${elems.length} for ${rt.text}.`, path);
      }
      for (let i = 0; i < elems.length; i++) validateRTypeValue(elems[i]!, value[i], issues, childPath(path, i));
      return;
    }
    case "json":
      if (!isPlain(value)) push(issues, `Expected plain JSON object.`, path);
      return;
  }
}

/** Freeze a Standard Schema v1.1 `~standard` metadata object. */
export function makeStandardProps<I, O>(
  validate: (value: unknown) => StandardSchemaV1Result<O>,
  input: (options: StandardJsonSchemaOptions) => Record<string, unknown>,
  output: (options: StandardJsonSchemaOptions) => Record<string, unknown>,
): StandardSchemaV1Props<I, O> {
  return Object.freeze({
    version: 1 as const,
    vendor: "chdf" as const,
    validate,
    jsonSchema: Object.freeze({ input, output }),
  });
}

const typeStdCache = /* @__PURE__ */ new WeakMap<object, StandardSchemaV1Props<any, any>>();

/** Lazily build and cache `TypeSpec["~standard"]` (L10-pure). */
export function typeStandardSchema(owner: object, text: string, rt: RType): StandardSchemaV1Props<any, any> {
  const hit = typeStdCache.get(owner);
  if (hit) return hit;
  const made = makeStandardProps(
    (value: unknown) => {
      const issues: StandardSchemaV1Issue[] = [];
      validateRTypeValue(rt, value, issues);
      return issues.length ? { issues } : { value };
    },
    (opts) => dtypeToStandardJsonSchema(parseDtype(text), "row", "input", checkJsonSchemaTarget(opts)),
    (opts) => dtypeToStandardJsonSchema(parseDtype(text), "row", "output", checkJsonSchemaTarget(opts)),
  );
  typeStdCache.set(owner, made);
  return made;
}

const attachedSpecCache = /* @__PURE__ */ new WeakMap<object, unknown>();

/** Return a frozen `TypeSpec` carrying a lazy cached non-enumerable `"~standard"` getter (idempotent, L10-pure). */
export function attachTypeStandardSchema<T>(spec: T): T {
  if (!spec || typeof spec !== "object" || "~standard" in spec) return spec;
  const hit = attachedSpecCache.get(spec);
  if (hit !== undefined) return hit as T;
  const descs = Object.getOwnPropertyDescriptors(spec);
  const copy = Object.defineProperties({}, {
    ...descs,
    "~standard": {
      get(this: { readonly text: string; readonly rt: RType }) {
        return typeStandardSchema(this, this.text, this.rt);
      },
      configurable: true,
    },
  });
  const frozen = Object.freeze(copy) as T;
  attachedSpecCache.set(spec, frozen);
  return frozen;
}

/** Wrap a `t` descriptor namespace so every static and constructed `TypeSpec` carries `"~standard"` without polluting `src/types.ts` or domain packs. */
export function withTypeStandardSchemas<T extends Record<string, unknown>>(raw: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "function") {
      out[k] = (...args: unknown[]) => attachTypeStandardSchema((v as (...a: unknown[]) => unknown)(...args));
    } else {
      out[k] = attachTypeStandardSchema(v);
    }
  }
  return Object.freeze(out) as T;
}

/** Build `DefinedTable["~standard"]` validating row objects and emitting read/insert JSON Schemas (ADR 0243). */
export function tableStandardSchema(
  columns: Readonly<Record<string, { readonly text: string; readonly rt: RType }>>,
  tableDefColumns: readonly { readonly name: string; readonly typeText: string; readonly default?: { readonly kind: "DEFAULT" | "MATERIALIZED" | "ALIAS" } }[],
): StandardSchemaV1Props<any, any> {
  const defByName = new Map(tableDefColumns.map((c) => [c.name, c.default?.kind] as const));
  const entries = Object.entries(columns);
  const colSet = new Set(entries.map(([k]) => k));
  const buildSchema = (io: "input" | "output", opts: StandardJsonSchemaOptions): Record<string, unknown> => {
    const target = checkJsonSchemaTarget(opts);
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [name, spec] of entries) {
      const dk = defByName.get(name);
      if (io === "input" && (dk === "MATERIALIZED" || dk === "ALIAS")) continue;
      properties[name] = dtypeToStandardJsonSchema(parseDtype(spec.text), "row", io, target);
      if (io === "output" || (!spec.rt.nullable && dk !== "DEFAULT")) required.push(name);
    }
    return {
      type: "object",
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    };
  };
  return makeStandardProps(
    (value: unknown) => {
      if (!isPlain(value)) return { issues: [{ message: "Expected a plain row object." }] };
      const issues: StandardSchemaV1Issue[] = [];
      for (const k of Object.keys(value)) {
        if (FORBIDDEN.has(k) || !colSet.has(k)) push(issues, `Unknown column "${k}".`, [k]);
      }
      for (const [name, spec] of entries) {
        const present = Object.prototype.hasOwnProperty.call(value, name) && value[name] !== undefined;
        if (!present) {
          if (!spec.rt.nullable && defByName.get(name) === undefined) push(issues, `Required column "${name}" is missing.`, [name]);
          continue;
        }
        validateRTypeValue(spec.rt, value[name], issues, [name]);
      }
      return issues.length ? { issues } : { value };
    },
    (opts) => buildSchema("input", opts),
    (opts) => buildSchema("output", opts),
  );
}

/** Extract a JSON Schema object from a Standard JSON Schema v1 (`~standard.jsonSchema`) object if present. */
export function tryStandardJsonSchema(schema: Record<string, unknown>, io: "input" | "output"): Record<string, unknown> | undefined {
  const std = schema["~standard"];
  if (!std || typeof std !== "object") return undefined;
  const js = (std as Record<string, unknown>)["jsonSchema"];
  if (!js || typeof js !== "object") return undefined;
  const jsRec = js as Record<string, unknown>;
  const fn = jsRec[io] ?? jsRec[io === "output" ? "input" : "output"];
  if (typeof fn !== "function") return undefined;
  for (const target of ["draft-2020-12", "draft-07"] as const) {
    try {
      const out = (fn as (opts: { readonly target: string }) => unknown)({ target });
      if (out && typeof out === "object" && !Array.isArray(out)) return out as Record<string, unknown>;
    } catch {
      // Try next supported JSON Schema draft target.
    }
  }
  return undefined;
}
