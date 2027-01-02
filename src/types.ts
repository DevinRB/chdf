// Run-time types: the `t` descriptors, and the coarse type model the builder and
// the compiler share. The static types live in spec/contracts.ts; this file is
// what they mean at run time. It is a first cut of the type table (spec §6.1).

import type { Duration, GeoKind, TJson, TypeSpec, ValidType } from "../spec/contracts.ts";
import { illFormed, typeText } from "./classify.ts";
import { fail } from "./errors.ts";
import { strict } from "./takes.ts";

export type Kind =
  | "bool" | "int" | "float" | "decimal" | "string" | "enum" | "date" | "time"
  | "uuid" | "ip" | "geo" | "h3" | "array" | "map" | "json" | "tuple" | "opaque" | "any";

/** What the builder and the compiler know about a value's type. */
export interface RType {
  readonly kind: Kind;
  readonly nullable: boolean;
  /** The server type with `Nullable` and `LowCardinality` removed: the type of a parameter beside it (S25). */
  readonly text: string;
  /** Integers and `H3Index`. */
  readonly bits?: number;
  readonly signed?: boolean;
  /** Decimals. */
  readonly scale?: number;
  /** `DateTime` is 0. */
  readonly precision?: number;
  /** Native ClickHouse geo type name when `kind === "geo"`. */
  readonly geo?: GeoKind;
  /** Nominal scheme brand on branded types (for example `"h3"` on `t.H3Index`). */
  readonly brand?: string;
  /** A closed domain (spec §4.2): Enum labels. */
  readonly labels?: readonly string[];
  /** A declared list (spec §4.2), in canonical text: suggested values. They complete, they advise, and they never restrict. */
  readonly hint?: readonly string[];
  /** The day the catalog snapshot this type came from was pulled, which `E-VALUE` names (spec §4.5). */
  readonly pulled?: string;
  readonly item?: RType;
  /** A `Map`: the type of its keys. `item` is the type of its values. */
  readonly key?: RType;
  /** A `Tuple`: the runtime type of each positional element (1-based in `tupleAt`). */
  readonly elements?: readonly RType[];
  /** Optional element field names for named ClickHouse tuples (`Tuple(a T1, b T2)`). */
  readonly elementNames?: readonly (string | undefined)[];
}

/** A server type as a value. `text` is the declared type; `rt` is what the client models. */
export interface TypeSpecImpl {
  readonly text: string;
  readonly suggested?: readonly string[];
  readonly brand?: string;
  readonly rt: RType;
}

function typeSpecToString(this: TypeSpecImpl): string {
  if (arguments.length > 0) fail("E-TYPE", `TypeSpec.toString takes no argument, and was given ${arguments.length}.`, { suggestion: "Call TypeSpec.toString with no arguments." });
  return this.text;
}

const freezeSpec = (obj: TypeSpecImpl): TypeSpecImpl => {
  Object.defineProperty(obj, "toString", { value: typeSpecToString, writable: true, configurable: true });
  return Object.freeze(obj);
};

const spec = (text: string, rt: Omit<RType, "nullable" | "text">, suggested?: readonly string[], brand?: string): TypeSpecImpl =>
  freezeSpec({ text, ...(suggested ? { suggested } : {}), ...(brand ? { brand } : {}), rt: Object.freeze({ nullable: false, text, ...rt }) });

const int = (bits: number, signed: boolean) => spec(`${signed ? "Int" : "UInt"}${bits}`, { kind: "int", bits, signed });

const TZ = /^[A-Za-z0-9_+\-/]{1,64}$/;

function count(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    fail("E-TYPE", `${what} must be an integer from ${min} to ${max}, not ${String(value)}.`);
  }
  return value;
}

/** A time-zone name, as it may stand in type text and in a bucket (L8). */
export function tzName(tz: unknown): string {
  return typeof tz === "string" && TZ.test(tz) ? tz : fail("E-TYPE", `${JSON.stringify(tz)} is not a time-zone name.`);
}

const zone = (tz: string): string => `'${tzName(tz)}'`;

/** A string literal inside type text, as the server writes one. */
export function quoteLabel(label: string): string {
  if (typeof label !== "string") fail("E-TYPE", `An Enum label must be a string, not ${typeof label}.`);
  if (illFormed(label)) fail("E-TYPE", "An Enum label must be valid UTF-8 (no lone surrogates).");
  return `'${label.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/**
 * An Enum with the value of each label, as the server writes the type: labels distinct, and in the order of
 * their numbers, which are distinct and within the width (decision 0033). That is the one spelling of each Enum.
 */
export function enumOf(members: readonly (readonly [label: string, value: number])[], bits = members.length <= 127 ? 8 : 16): TypeSpecImpl {
  const labels = members.map(([label]) => label);
  if (labels.length === 0) fail("E-TYPE", "An Enum needs at least one label.");
  if (new Set(labels).size !== labels.length) fail("E-TYPE", "Enum labels must be distinct.");
  const most = bits === 8 ? 127 : 32767;
  const text = `Enum${bits}(${members.map(([label, value]) => `${quoteLabel(label)} = ${count(value, "An Enum value", -most - 1, most)}`).join(", ")})`;
  if (members.some(([, value], i) => i > 0 && value <= members[i - 1]![1])) fail("E-TYPE", "An Enum's labels must be in the order of their numbers, each number once.");
  return spec(text, { kind: "enum", labels: Object.freeze(labels) });
}

/** Parse either variadic labels (`1..n`) or a `{ [label]: code }` record sorted by ascending integer code (decision 0108). */
function makeEnum(args: readonly unknown[], bits?: 8 | 16): TypeSpecImpl {
  if (args.length === 0) fail("E-TYPE", "An Enum needs at least one label.");
  const first = args[0];
  if (typeof first === "object" && first !== null && !Array.isArray(first)) {
    if (args.length > 1) fail("E-TYPE", "An Enum record takes a single object argument.");
    const proto = Object.getPrototypeOf(first);
    if (proto !== Object.prototype && proto !== null) fail("E-TYPE", "An Enum map must be a plain object mapping labels to integer codes.");
    const entries = Object.entries(first);
    if (entries.length === 0) fail("E-TYPE", "An Enum needs at least one label.");
    const pairs: [string, number][] = [];
    const seen = new Set<number>();
    for (const [label, value] of entries) {
      if (typeof value !== "number" || !Number.isInteger(value)) fail("E-TYPE", `An Enum value must be an integer, not ${String(value)}.`);
      if (seen.has(value)) fail("E-TYPE", `Enum numeric codes must be distinct (duplicate code ${value}).`);
      seen.add(value);
      pairs.push([label, value]);
    }
    const width = bits ?? (pairs.every(([, v]) => v >= -128 && v <= 127) ? 8 : 16);
    pairs.sort((a, b) => a[1] - b[1]);
    return enumOf(pairs, width);
  }
  const width = bits ?? (args.length <= 127 ? 8 : 16);
  return enumOf(args.map((label, i) => [label as string, i + 1]), width);
}

const specs = {
  Bool: spec("Bool", { kind: "bool", labels: ["true", "false"] }),
  Int8: int(8, true), Int16: int(16, true), Int32: int(32, true), Int64: int(64, true), Int128: int(128, true), Int256: int(256, true),
  UInt8: int(8, false), UInt16: int(16, false), UInt32: int(32, false), UInt64: int(64, false), UInt128: int(128, false), UInt256: int(256, false),
  Float32: spec("Float32", { kind: "float", bits: 32 }),
  Float64: spec("Float64", { kind: "float", bits: 64 }),
  String: spec("String", { kind: "string" }),
  Date: spec("Date", { kind: "date" }),
  Date32: spec("Date32", { kind: "date" }),
  UUID: spec("UUID", { kind: "uuid" }),
  IPv4: spec("IPv4", { kind: "ip" }),
  IPv6: spec("IPv6", { kind: "ip" }),
  Point: spec("Point", { kind: "geo", geo: "Point" }),
  Ring: spec("Ring", { kind: "geo", geo: "Ring" }),
  LineString: spec("LineString", { kind: "geo", geo: "LineString" }),
  MultiPoint: spec("MultiPoint", { kind: "geo", geo: "MultiPoint" }),
  MultiLineString: spec("MultiLineString", { kind: "geo", geo: "MultiLineString" }),
  Polygon: spec("Polygon", { kind: "geo", geo: "Polygon" }),
  MultiPolygon: spec("MultiPolygon", { kind: "geo", geo: "MultiPolygon" }),
  Geometry: spec("Geometry", { kind: "geo", geo: "Geometry" }),
  /** Branded 64-bit H3 hexagonal spatial cell index stored as `UInt64` with identifier scheme `"h3"`. */
  H3Index: spec("UInt64", { kind: "h3", bits: 64, signed: false, brand: "h3" }, undefined, "h3"),

  Decimal(precision: number, scale: number): TypeSpecImpl {
    count(precision, "Decimal precision", 1, 76);
    count(scale, "Decimal scale", 0, precision);
    return spec(`Decimal(${precision}, ${scale})`, { kind: "decimal", bits: precision, scale });
  },
  FixedString(length: number): TypeSpecImpl {
    return spec(`FixedString(${count(length, "FixedString length", 1, 1_000_000)})`, { kind: "string" });
  },
  DateTime(tz?: string): TypeSpecImpl {
    return spec(tz === undefined ? "DateTime" : `DateTime(${zone(tz)})`, { kind: "time", precision: 0 });
  },
  DateTime64(precision: number, tz?: string): TypeSpecImpl {
    count(precision, "DateTime64 precision", 0, 9);
    return spec(`DateTime64(${precision}${tz === undefined ? "" : `, ${zone(tz)}`})`, { kind: "time", precision });
  },
  Enum(...args: readonly unknown[]): TypeSpecImpl {
    return makeEnum(args);
  },
  Enum8(...args: readonly unknown[]): TypeSpecImpl {
    return makeEnum(args, 8);
  },
  Enum16(...args: readonly unknown[]): TypeSpecImpl {
    return makeEnum(args, 16);
  },
  /** A `String` with suggested values. The server type is still `String`. */
  Hint(...values: readonly string[]): TypeSpecImpl {
    return spec("String", { kind: "string", hint: Object.freeze([...values]) }, Object.freeze([...values]));
  },
  /** A `String` carrying a nominal identifier brand (`scheme`). The server type is still `String`. */
  Brand(scheme: unknown): TypeSpecImpl {
    if (typeof scheme !== "string" || !scheme.trim() || illFormed(scheme)) {
      fail("E-TYPE", `t.Brand() requires a non-empty identifier scheme string, got ${JSON.stringify(scheme)}.`);
    }
    return spec("String", { kind: "string" }, undefined, scheme);
  },
  Nullable(inner: TypeSpecImpl): TypeSpecImpl {
    if (inner.rt.nullable) fail("E-TYPE", "The server has no Nullable(Nullable(T)).");
    if (inner.rt.kind === "array" || inner.rt.kind === "map" || inner.rt.kind === "tuple" || inner.rt.kind === "json" || inner.rt.kind === "geo") fail("E-TYPE", `The server has no Nullable(${inner.text}).`);
    return freezeSpec({ ...inner, text: `Nullable(${inner.text})`, rt: Object.freeze({ ...inner.rt, nullable: true }) });
  },
  /** Changes storage, not values: the client type is the inner one. */
  LowCardinality(inner: TypeSpecImpl): TypeSpecImpl {
    return freezeSpec({ ...inner, text: `LowCardinality(${inner.text})` });
  },
  Array(item: TypeSpecImpl): TypeSpecImpl {
    return spec(`Array(${item.text})`, { kind: "array", item: item.rt });
  },
  Map(key: TypeSpecImpl, value: TypeSpecImpl): TypeSpecImpl {
    return spec(`Map(${key.text}, ${value.text})`, { kind: "map", key: key.rt, item: value.rt });
  },
  /** ClickHouse native `JSON` semi-structured object column (decision 0139). */
  JSON: spec("JSON", { kind: "json" }),
  /** ClickHouse `Tuple(...)` composite column with typed positional or named elements (decisions 0139, 0179). */
  Tuple(...items: readonly unknown[]): TypeSpecImpl {
    if (items.length === 0) fail("E-TYPE", "Tuple() requires at least one element type.");
    const isTypeSpec = (x: unknown): x is TypeSpecImpl =>
      typeof x === "object" &&
      x !== null &&
      typeof (x as TypeSpecImpl).text === "string" &&
      typeof (x as TypeSpecImpl).rt === "object" &&
      (x as TypeSpecImpl).rt !== null &&
      typeof (x as TypeSpecImpl).rt.kind === "string";
    if (items.length === 1 && typeof items[0] === "object" && items[0] !== null && !Array.isArray(items[0]) && !isTypeSpec(items[0])) {
      const rec = items[0] as Record<string, unknown>;
      const proto = Object.getPrototypeOf(rec);
      if (proto !== Object.prototype && proto !== null) fail("E-TYPE", "Tuple() named fields must be a plain object mapping field names to type specs from t.");
      const entries = Object.entries(rec);
      if (entries.length === 0) fail("E-TYPE", "Tuple() requires at least one field.");
      const elements: RType[] = [];
      const names: string[] = [];
      const parts: string[] = [];
      for (const [field, val] of entries) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) fail("E-TYPE", `Tuple() field name ${JSON.stringify(field)} must be a valid identifier.`);
        if (!isTypeSpec(val)) fail("E-TYPE", `Tuple() field ${JSON.stringify(field)} must be a type spec from t.`);
        names.push(field);
        elements.push(val.rt);
        parts.push(`${field} ${val.text}`);
      }
      return spec(`Tuple(${parts.join(", ")})`, {
        kind: "tuple",
        elements: Object.freeze(elements),
        elementNames: Object.freeze(names),
      });
    }
    const typed = items as readonly TypeSpecImpl[];
    for (const item of typed) {
      if (!isTypeSpec(item)) fail("E-TYPE", "Tuple() element must be a type spec from t.");
    }
    return spec(`Tuple(${typed.map((item) => item.text).join(", ")})`, { kind: "tuple", elements: Object.freeze(typed.map((item) => item.rt)) });
  },
  /** A type outside the modelled subset. Its text passes the type grammar (L8). */
  opaque(text: string): TypeSpecImpl {
    return spec(typeText(text), { kind: "opaque" });
  },
};
// What each constructor takes, as the contracts give it. `Enum`, `Hint`, and `Tuple` take many.
strict(specs, { Decimal: 2, FixedString: 1, DateTime: 1, DateTime64: 2, Brand: 1, Nullable: 1, LowCardinality: 1, Array: 1, Map: 2, opaque: 1 });
export const t = Object.freeze(specs);

export interface JsonTypeOptions {
  /** ClickHouse 26.9+ `SHARED` typed JSON paths (e.g. `{ a: t.UInt64, "meta.tag": t.LowCardinality(t.String) }`). */
  readonly shared?: Readonly<Record<string, TypeSpec<ValidType, boolean>>>;
  /** Optional `max_dynamic_paths` parameter. */
  readonly maxDynamicPaths?: number;
  /** Optional `max_dynamic_types` parameter. */
  readonly maxDynamicTypes?: number;
}

const JSON_SHARED_PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/**
 * Build a typed ClickHouse `JSON(...)` `TypeSpec`, supporting `JSON(SHARED ...)` typed paths
 * and `max_dynamic_paths` / `max_dynamic_types` options (L8-validated, ADR 0245).
 */
export function json(options?: JsonTypeOptions): TypeSpec<TJson, false> {
  if (options === undefined) return t.JSON as unknown as TypeSpec<TJson, false>;
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    fail("E-TYPE", "json() options must be a plain object.");
  }
  const clauses: string[] = [];
  if (options.maxDynamicPaths !== undefined) {
    clauses.push(`max_dynamic_paths=${count(options.maxDynamicPaths, "json() maxDynamicPaths", 0, 1_000_000)}`);
  }
  if (options.maxDynamicTypes !== undefined) {
    clauses.push(`max_dynamic_types=${count(options.maxDynamicTypes, "json() maxDynamicTypes", 0, 255)}`);
  }
  if (options.shared !== undefined) {
    if (typeof options.shared !== "object" || options.shared === null || Array.isArray(options.shared)) {
      fail("E-TYPE", "json() `shared` must be a plain object mapping paths to type specs from t.");
    }
    const entries = Object.entries(options.shared);
    if (entries.length > 0) {
      const sharedParts: string[] = [];
      for (const [path, rawVal] of entries) {
        if (!JSON_SHARED_PATH_RE.test(path)) {
          fail("E-NAME", `json() shared path ${JSON.stringify(path)} must contain dot-separated identifier segments.`);
        }
        const val = rawVal as unknown as TypeSpecImpl;
        if (typeof val !== "object" || val === null || typeof val.text !== "string" || typeof val.rt !== "object" || val.rt === null) {
          fail("E-TYPE", `json() shared path ${JSON.stringify(path)} must be a type spec from t.`);
        }
        const formattedPath = path.includes(".") ? `\`${path}\`` : path;
        sharedParts.push(`${formattedPath} ${val.text}`);
      }
      clauses.push(`SHARED ${sharedParts.join(", ")}`);
    }
  }
  if (clauses.length === 0) return t.JSON as unknown as TypeSpec<TJson, false>;
  return spec(`JSON(${clauses.join(", ")})`, { kind: "json" }) as unknown as TypeSpec<TJson, false>;
}

export const ANY: RType = Object.freeze({ kind: "any", nullable: true, text: "" });
export const BOOL: RType = t.Bool.rt;
export const FLOAT: RType = t.Float64.rt;
export const UINT64: RType = t.UInt64.rt;

export const nullable = (rt: RType, on = true): RType => (rt.nullable === on ? rt : Object.freeze({ ...rt, nullable: on }));
export const isNumeric = (rt: RType): boolean => rt.kind === "int" || rt.kind === "float" || rt.kind === "decimal" || rt.kind === "any";

/** Lower IR type text (`H3Index`) to ClickHouse SQL/wire type text (`UInt64`). */
export const sqlTypeText = (text: string): string => (text.includes("H3Index") ? text.replace(/\bH3Index\b/g, "UInt64") : text);

function containsH3(rt: RType): boolean {
  if (rt.kind === "h3") return true;
  if (rt.item && containsH3(rt.item)) return true;
  if (rt.key && containsH3(rt.key)) return true;
  if (rt.elements) {
    for (const el of rt.elements) if (containsH3(el)) return true;
  }
  return false;
}

function irBaseText(rt: RType): string {
  if (!containsH3(rt)) return rt.text;
  if (rt.kind === "h3") return "H3Index";
  if (rt.kind === "array" && rt.item) return `Array(${irTypeText(rt.item)})`;
  if (rt.kind === "map" && rt.key && rt.item) return `Map(${irTypeText(rt.key)}, ${irTypeText(rt.item)})`;
  if (rt.kind === "tuple" && rt.elements?.length) {
    const parts = rt.elements.map((el, i) => (rt.elementNames?.[i] ? `${rt.elementNames[i]} ${irTypeText(el)}` : irTypeText(el)));
    return `Tuple(${parts.join(", ")})`;
  }
  return rt.text;
}

/** Format `rt` for IR nodes (`cast`, `as`, `lit`, `param`), canonical source, and diagnostics, preserving `H3Index`. */
export function irTypeText(rt: RType): string {
  const base = irBaseText(rt);
  if (!base) return "";
  return rt.nullable && !base.startsWith("Nullable(") && !base.startsWith("LowCardinality(Nullable(")
    ? `Nullable(${base})`
    : base;
}

/** True when `rt` is a `Tuple` containing a `Nullable` element (directly or inside a nested `Tuple`), where ClickHouse `=` / `!=` propagate `NULL` and return `Nullable(UInt8)`. */
export function tupleHasNullable(rt: RType): boolean {
  if (rt.kind !== "tuple" || !rt.elements) return false;
  return rt.elements.some((el) => el.nullable || tupleHasNullable(el));
}

/** True when `rt` is a float or a composite (`Array`, `Map`, `Tuple`, geo) containing a float anywhere inside. */
export function containsFloat(rt: RType): boolean {
  if (rt.kind === "float" || rt.kind === "geo") return true;
  if (rt.kind === "array") return rt.item !== undefined && containsFloat(rt.item);
  if (rt.kind === "map") return (rt.key !== undefined && containsFloat(rt.key)) || (rt.item !== undefined && containsFloat(rt.item));
  if (rt.kind === "tuple") return rt.elements !== undefined && rt.elements.some(containsFloat);
  return false;
}

/**
 * Whether two types may be compared (contracts: `Peer`). An integer compares with every number, but a decimal and a
 * float do not compare with each other, and a `Date` does not compare with a `DateTime` (S27): each needs a cast.
 */
export function comparable(a: RType, b: RType): boolean {
  if (a.kind === "any" || b.kind === "any") return true;
  // Two arrays compare when what they hold compares, two maps when their keys and values do, and two tuples when elementwise comparable.
  if (a.kind === "array" && b.kind === "array") return !a.item || !b.item || comparable(a.item, b.item);
  if (a.kind === "map" && b.kind === "map") return !a.key || !b.key || !a.item || !b.item || (comparable(a.key, b.key) && comparable(a.item, b.item));
  if (a.kind === "tuple" && b.kind === "tuple") return !a.elements || !b.elements || (a.elements.length === b.elements.length && a.elements.every((el, i) => comparable(el, b.elements![i]!)));
  if (a.kind === "geo" && b.kind === "geo") return a.geo === b.geo;
  if (a.kind === b.kind) return true;
  return /^(int (float|decimal)|(float|decimal) int|string enum|enum string)$/.test(`${a.kind} ${b.kind}`);
}

/** The kinds a key of a join may have: those a server compares, as a key, as `eq` does, a float once it is normalized. */
const KEY_KINDS = /^(bool|int|float|decimal|string|enum|date|time|uuid|ip|h3)$/;

/**
 * The narrowest integer type that holds every value of two integer types, which is exact; nothing for an unsigned integer of 256
 * bits beside a signed one, which has none.
 */
function intCast(a: RType, b: RType): string | undefined {
  const bits = Math.max(a.bits!, b.bits!);
  if (a.signed === b.signed) return `${a.signed ? "Int" : "UInt"}${bits}`;
  const unsigned = a.signed ? b : a;
  const wide = Math.max(bits, unsigned.bits! * 2);
  return wide <= 256 ? `Int${wide}` : undefined;
}

/**
 * How one key of a join is written so that the server, comparing it with the other's by its bits, compares the two as `eq` does
 * (S6, S27). Each is exact.
 *   - `it`: the value; `cast`: brought to an integer type that holds every value of both.
 *   - `float`: NaN as NULL, and -0 as 0.
 *   - `whole`: a float beside an integer, as that integer's type where it is one of its values, and NULL where it is none.
 *   - `units`: a decimal beside an integer, as the integer type of `to` where it is a whole number, and NULL where it is not.
 *   - `decimal`: a decimal of 76 digits at `scale` places, the most of the two, each of at most 38 digits.
 *   - `date32`: a `Date` as a `Date32`.
 *   - `instant`: a time as its seconds since the epoch, a decimal of `precision` places, the finer of the two: the instant, whatever
 *     its zone. `seconds`: a `DateTime`, whose number is its seconds.
 *   - `label`: an Enum as its label.
 * `float`, `whole` and `units` make NULL of a value that meets nothing, which `nullsEqual` must tell from NULL (`meetsNothing`).
 */
export type KeyForm =
  | { readonly as: "it" }
  | { readonly as: "cast"; readonly to: string }
  | { readonly as: "float" }
  | { readonly as: "whole"; readonly to: string }
  | { readonly as: "units"; readonly to: string }
  | { readonly as: "decimal"; readonly scale: number }
  | { readonly as: "date32" }
  | { readonly as: "instant"; readonly precision: number; readonly seconds: boolean }
  | { readonly as: "label" }
  | { readonly as: "trim"; readonly label?: true };

/** Whether a key in this form can be a value that is not NULL and meets nothing: NaN, or a fraction beside an integer. */
export const meetsNothing = (form: KeyForm): boolean => form.as === "float" || form.as === "whole" || form.as === "units";

const IT: KeyForm = Object.freeze({ as: "it" });
/** The integer type of a decimal's whole part: what holds every whole number it has. */
const wholeOf = (decimal: RType): RType => (decimal.bits! <= 9 ? t.Int32 : decimal.bits! <= 18 ? t.Int64 : decimal.bits! <= 38 ? t.Int128 : t.Int256).rt;
const fixed = (rt: RType): boolean => rt.text.startsWith("FixedString");

/**
 * How the two keys of a join are written, the left's first (`KeyForm`), where both sides' types compare (`comparable`); or, where
 * no lowering is built, what to do meanwhile, for the refusal by name.
 */
export function joinKeys(a: RType, b: RType): readonly [KeyForm, KeyForm] | string {
  const ONE_TYPE = "Join on keys of one type: bring one side to the other's type before the join.";
  // A server joins an array, a map or a tuple by its bits, where eq compares what it holds: 0 and -0, NaN (S27, decision 0094).
  if (!KEY_KINDS.test(a.kind) || !KEY_KINDS.test(b.kind)) return a.kind === b.kind && a.text === b.text ? "A server joins an array, a map or a tuple by its bits, where eq compares what it holds (S27): join on scalar keys." : ONE_TYPE;
  if (a.kind === "float" && b.kind === "float") return [{ as: "float" }, { as: "float" }];
  if (a.kind === b.kind && a.text === b.text) return [IT, IT];
  const flip = (made: readonly [KeyForm, KeyForm] | string): readonly [KeyForm, KeyForm] | string => (typeof made === "string" ? made : [made[1], made[0]]);
  const kinds = `${a.kind} ${b.kind}`;
  switch (kinds) {
    // Decision 0063 / 0094: FixedString beside String or another FixedString compares with trailing zero bytes stripped.
    case "string string": return [fixed(a) ? { as: "label" } : { as: "trim" }, fixed(b) ? { as: "label" } : { as: "trim" }];
    case "int int": {
      const to = intCast(a, b);
      return to === undefined ? ONE_TYPE : [a.text === to ? IT : { as: "cast", to }, b.text === to ? IT : { as: "cast", to }];
    }
    // Exact for every integer width (<=64 via accurateCastOrNull, >64 via exact IEEE-754 bit extraction, decision 0094).
    case "int float": return [IT, { as: "whole", to: a.text }];
    case "float int": return flip(joinKeys(b, a));
    case "decimal int": {
      const to = intCast(wholeOf(a), b);
      return to === undefined ? ONE_TYPE : [{ as: "units", to }, b.text === to ? IT : { as: "cast", to }];
    }
    case "int decimal": return flip(joinKeys(b, a));
    // Decimals of other places are compared as decimals of 76 digits, each of at most 38; wider mixed-scale decimals stay refused (decision 0094).
    case "decimal decimal": return a.bits! > 38 || b.bits! > 38 ? ONE_TYPE : [{ as: "decimal", scale: Math.max(a.scale!, b.scale!) }, { as: "decimal", scale: Math.max(a.scale!, b.scale!) }];
    case "enum string": return fixed(b) ? [{ as: "trim", label: true }, { as: "label" }] : [{ as: "label" }, IT];
    case "string enum": return flip(joinKeys(b, a));
    // Two Enums with different labels compare by label text (#222, decision 0094).
    case "enum enum": return [{ as: "label" }, { as: "label" }];
    // IPv4 beside IPv6 maps IPv4 to RFC 4291 IPv4-mapped IPv6 (#222, decision 0094).
    case "ip ip": return [a.text === "IPv4" ? { as: "cast", to: "IPv6" } : IT, b.text === "IPv4" ? { as: "cast", to: "IPv6" } : IT];
    case "date date": return [a.text === "Date" ? { as: "date32" } : IT, b.text === "Date" ? { as: "date32" } : IT];
    case "time time": {
      const precision = Math.max(a.precision!, b.precision!);
      const seconds = (rt: RType): boolean => !rt.text.startsWith("DateTime64");
      return [{ as: "instant", precision, seconds: seconds(a) }, { as: "instant", precision, seconds: seconds(b) }];
    }
    default: return ONE_TYPE;
  }
}

/** The fix for one of the two pairs S27 says do not compare, inside an array or a map too, and nothing for any other pair. */
export function castOneSide(a: RType, b: RType): string | undefined {
  if (a.kind === b.kind && (a.kind === "array" || a.kind === "map")) {
    return (a.key && b.key && castOneSide(a.key, b.key)) || (a.item && b.item ? castOneSide(a.item, b.item) : undefined);
  }
  const kinds = `${a.kind} ${b.kind}`;
  if (/^(date time|time date)$/.test(kinds)) return "Cast one side, in a stated zone.";
  if (/^(float decimal|decimal float)$/.test(kinds)) return "Cast one side: d.cast(t.Float64), or the float to a decimal.";
  return undefined;
}

const tzOf = (rt: RType): string | undefined => /'([^']*)'/.exec(rt.text)?.[1];
const intDigits = (rt: RType): number => (rt.bits! <= 8 ? 3 : rt.bits! <= 16 ? 5 : rt.bits! <= 32 ? 10 : rt.bits! <= 64 ? 20 : rt.bits! <= 128 ? 39 : 78);

/** Lossless common ClickHouse type holding both keys of a full outer join (S9, decisions 0093, 0094), or refusal guidance. */
export function fullKeyType(a: RType, b: RType): RType | string {
  const nulls = a.nullable || b.nullable;
  if (a.kind === b.kind && a.text === b.text) return nullable(a, nulls);
  const kinds = `${a.kind} ${b.kind}`;
  const dec = (p: number, s: number): RType => t.Decimal(p <= 9 ? 9 : p <= 18 ? 18 : p <= 38 ? 38 : 76, s).rt;
  switch (kinds) {
    case "float float": return nullable(t.Float64.rt, nulls);
    case "int int": {
      const to = intCast(a, b);
      return to ? nullable((t as unknown as Record<string, TypeSpecImpl>)[to]!.rt, nulls) : "Cast one side to a common integer type before the full join.";
    }
    case "int float": return a.bits! <= 32 ? nullable(t.Float64.rt, nulls) : `A full outer join merges its key into one column, and no type holds both ${a.text} and ${b.text} without precision loss: cast one side before the join.`;
    case "float int": return fullKeyType(b, a);
    case "decimal decimal": {
      const s = Math.max(a.scale!, b.scale!);
      const p = Math.max(a.bits! - a.scale!, b.bits! - b.scale!) + s;
      return p <= 76 ? nullable(dec(p, s), nulls) : "Cast one side to a common Decimal type before the full join.";
    }
    case "decimal int": {
      const p = Math.max(a.bits! - a.scale!, intDigits(b)) + a.scale!;
      return p <= 76 ? nullable(dec(p, a.scale!), nulls) : "Cast one side to a common Decimal type before the full join.";
    }
    case "int decimal": return fullKeyType(b, a);
    case "string string": case "enum string": case "string enum": case "enum enum": return nullable(t.String.rt, nulls);
    case "ip ip": return nullable(t.IPv6.rt, nulls);
    case "date date": return nullable(t.Date32.rt, nulls);
    case "time time": {
      const p = Math.max(a.precision!, b.precision!);
      const tz = tzOf(a) ?? tzOf(b);
      return nullable(t.DateTime64(p, tz).rt, nulls);
    }
    default: return "Join on keys of one type: bring one side to the other's type before the full join.";
  }
}

/** Whether a type is a non-scalar composite (`Array`, `Map`, `Tuple`, `JSON`, geo) that stays non-nullable with an empty/type default on outer joins (S8, decision 0178). */
export const isNonScalarOuter = (rt: RType): boolean =>
  rt.kind === "array" || rt.kind === "map" || rt.kind === "tuple" || rt.kind === "json" || rt.kind === "geo";

/** Output runtime type for a column from an unmatched outer-join side or absent `unionByName` branch (S8, decision 0178). */
export const outerRt = (rt: RType): RType => (isNonScalarOuter(rt) ? rt : nullable(rt, true));

/** Lossless common ClickHouse type uniting two columns by name (`unionByName`, decision 0178), or a refusal message. */
export function unionColType(a: RType, b: RType): RType | string {
  if (a.kind === "any" || b.kind === "any") return ANY;
  if (a.kind === b.kind && a.text === b.text && a.text) {
    return a.kind === "array" || a.kind === "map" || a.kind === "geo" ? nullable(a, false) : nullable(a, a.nullable || b.nullable);
  }
  if (a.kind === "array" && b.kind === "array" && a.item && b.item) {
    const elem = unionColType(a.item, b.item);
    if (typeof elem === "string") return elem;
    return elem.kind === "any" || !elem.text
      ? ANY
      : Object.freeze({ kind: "array", nullable: false, text: `Array(${elem.nullable ? `Nullable(${elem.text})` : elem.text})`, item: elem });
  }
  if (a.kind === "map" && b.kind === "map" && a.key && b.key && a.item && b.item) {
    const k = unionColType(a.key, b.key);
    if (typeof k === "string") return k;
    if (k.nullable) return "Map keys cannot be Nullable in ClickHouse.";
    const v = unionColType(a.item, b.item);
    if (typeof v === "string") return v;
    return k.kind === "any" || v.kind === "any" || !k.text || !v.text
      ? ANY
      : Object.freeze({ kind: "map", nullable: false, text: `Map(${k.text}, ${v.nullable ? `Nullable(${v.text})` : v.text})`, key: k, item: v });
  }
  if (a.kind === "tuple" && b.kind === "tuple" && a.elements && b.elements) {
    if (a.elements.length !== b.elements.length) {
      return `Cannot unite Tuple with ${a.elements.length} element(s) and Tuple with ${b.elements.length} element(s).`;
    }
    const elems: RType[] = [];
    for (let i = 0; i < a.elements.length; i++) {
      const merged = unionColType(a.elements[i]!, b.elements[i]!);
      if (typeof merged === "string") return merged;
      if (merged.kind === "any" || !merged.text) return ANY;
      elems.push(merged);
    }
    const aNames = a.elementNames;
    const bNames = b.elementNames;
    const keepNames =
      aNames !== undefined &&
      bNames !== undefined &&
      aNames.length === elems.length &&
      bNames.length === elems.length &&
      aNames.every((n, i) => typeof n === "string" && n.length > 0 && n === bNames[i]);
    const parts = elems.map((el, i) => {
      const elText = el.nullable ? `Nullable(${el.text})` : el.text;
      return keepNames ? `${aNames![i]!} ${elText}` : elText;
    });
    const outNull = a.nullable || b.nullable;
    return Object.freeze({
      kind: "tuple",
      nullable: outNull,
      text: `Tuple(${parts.join(", ")})`,
      elements: Object.freeze(elems),
      ...(keepNames ? { elementNames: Object.freeze([...aNames!]) } : {}),
    });
  }
  if (a.kind === "time" && b.kind === "time") {
    const tzA = tzOf(a);
    const tzB = tzOf(b);
    if (tzA !== tzB) return `Cannot unite ${a.text} and ${b.text} with differing time zones: cast one side to a shared time zone before unionByName().`;
  }
  const merged = fullKeyType(a, b);
  return typeof merged === "string" ? merged.replaceAll("full join", "unionByName()") : merged;
}

/** Resolve unified column list (first-seen order, widened types, S8 missing defaults) across `unionByName` branches (decision 0178). */
export function resolveUnionSchema(
  branches: readonly (readonly { readonly name: string; readonly rt: RType }[])[],
  allowMissing: boolean,
): readonly { readonly name: string; readonly rt: RType }[] {
  const order: string[] = [];
  const maps = branches.map((cols) => {
    const map = new Map<string, RType>();
    for (const c of cols) {
      if (!map.has(c.name)) {
        if (!order.includes(c.name)) order.push(c.name);
        map.set(c.name, c.rt);
      }
    }
    return map;
  });
  if (!allowMissing) {
    for (let i = 0; i < maps.length; i++) {
      const m = maps[i]!;
      for (const name of order) {
        if (!m.has(name)) {
          fail("E-TYPE", `unionByName({ allowMissing: false }) requires all branches to share the same column set, but branch ${i + 1} is missing column ${JSON.stringify(name)}.`);
        }
      }
    }
  }
  return order.map((name) => {
    let acc: RType | undefined;
    let missing = false;
    for (const m of maps) {
      const rt = m.get(name);
      if (rt === undefined) {
        missing = true;
        continue;
      }
      if (acc === undefined) {
        acc = rt;
      } else {
        const merged = unionColType(acc, rt);
        if (typeof merged === "string") {
          fail("E-TYPE", `unionByName() cannot unite column ${JSON.stringify(name)} (${acc.nullable ? `Nullable(${acc.text})` : acc.text} vs ${rt.nullable ? `Nullable(${rt.text})` : rt.text}): ${merged}`);
        }
        acc = merged;
      }
    }
    let finalRt = acc!;
    if (missing) {
      if (finalRt.kind === "opaque") {
        fail("E-TYPE", `unionByName() cannot fill missing opaque column ${JSON.stringify(name)} (${finalRt.text || finalRt.kind}).`);
      }
      finalRt = finalRt.kind === "any" ? ANY : outerRt(finalRt);
    }
    return { name, rt: finalRt };
  });
}

/**
 * Promoted column type for `join({ knownAt: "later" })` / `join({ recordedAt: "later" })`,
 * or a human-readable mismatch reason when the two clocks cannot share a timeline (S15, S27).
 */
export function laterClockType(a: RType, b: RType): RType | string {
  const show = (rt: RType): string => (rt.nullable ? `Nullable(${rt.text})` : rt.text);
  const mismatch = `left is ${show(a)} and right is ${show(b)}`;
  if (a.kind === "any" && b.kind === "any") return a.nullable || b.nullable ? nullable(a, true) : a;
  if (a.kind !== b.kind || (a.kind !== "date" && a.kind !== "time")) {
    return `both columns must have compatible date or time types (${mismatch})`;
  }
  const nulls = a.nullable || b.nullable;
  if (a.kind === "date") {
    return nullable(a.text === "Date" && b.text === "Date" ? t.Date.rt : t.Date32.rt, nulls);
  }
  const tzA = tzOf(a);
  const tzB = tzOf(b);
  if (tzA !== tzB) {
    return `both time columns must share the same timezone (${mismatch})`;
  }
  const is64 = a.text.startsWith("DateTime64") || b.text.startsWith("DateTime64");
  const prec = Math.max(a.precision ?? 0, b.precision ?? 0);
  const base = is64 ? t.DateTime64(prec, tzA).rt : t.DateTime(tzA).rt;
  return nullable(base, nulls);
}

export const DAY = 86_400_000_000_000n;
export const CALENDAR_DIFF_UNITS = ["mo", "q", "y"] as const;
export const FIXED_TIME_DIFF_UNITS = ["ns", "us", "ms", "s", "m", "h", "d", "w"] as const;
export const TIME_DIFF_UNITS = ["ns", "us", "ms", "s", "m", "h", "d", "w", "mo", "q", "y"] as const;
export const DATE_DIFF_UNITS = ["d", "w", "mo", "q", "y"] as const;
export const UNIX_TIMESTAMP_UNITS = ["s", "ms", "us", "ns"] as const;
export type CalendarDiffUnit = (typeof CALENDAR_DIFF_UNITS)[number];
export type FixedTimeDiffUnit = (typeof FIXED_TIME_DIFF_UNITS)[number];
export type TimeDiffUnit = (typeof TIME_DIFF_UNITS)[number];
export type UnixTimestampUnit = (typeof UNIX_TIMESTAMP_UNITS)[number];
export const isCalendarDiffUnit = (unit: string): unit is CalendarDiffUnit => unit === "mo" || unit === "q" || unit === "y";
export const SCALAR_LIT = /^(bool|int|float|decimal|string|enum|date|time|uuid|ip|h3)$/;
export const isBool = (rt: RType): boolean => rt.kind === "bool" || rt.kind === "any";

type Arith = "ADD" | "SUB" | "MUL";

const rtName = (rt: RType): string => rt.text || rt.kind;
const intRt = (bits: number, signed: boolean): RType => t[`${signed ? "Int" : "UInt"}${bits}` as "Int8"].rt;
const nextBits = (bits: number): number => Math.min(bits * 2, 256);

export function numbers(what: string, ...operands: readonly RType[]): boolean {
  for (const rt of operands) if (!isNumeric(rt)) fail("E-TYPE", `${what} requires numeric operands, not ${rtName(rt)}.`);
  return operands.every((rt) => rt.kind !== "any");
}

export const magnitude = (rt: RType): number =>
  rt.kind === "decimal" ? ((digits) => (digits <= 9 ? 31 : digits <= 18 ? 63 : digits <= 38 ? 127 : 255))(rt.bits ?? 38) : (rt.bits ?? 64) - (rt.signed === false ? 0 : 1);

const past128 = (...operands: readonly RType[]): boolean => operands.some((rt) => magnitude(rt) > 128);

function decimalResult(scale: number, what: string, ...operands: readonly RType[]): RType {
  const digits = past128(...operands) ? 76 : 38;
  if (scale > digits) {
    fail("E-TYPE", `${what} requires scale ${scale}, which exceeds its ${digits}-digit decimal precision (S13).`, { suggestion: digits === 38 ? "Call widen() on an operand to promote the result to 76 digits (Decimal256)." : "Cast an operand to a decimal with smaller scale." });
  }
  return t.Decimal(digits, scale).rt;
}

export function arithmeticType(op: Arith, a: RType, b: RType): RType {
  if (!numbers("Arithmetic", a, b)) return ANY;
  const isNull = a.nullable || b.nullable;
  if (a.kind === "float" || b.kind === "float") return nullable(FLOAT, isNull);
  if (a.kind === "decimal" || b.kind === "decimal") {
    const [x, y] = [a.scale ?? 0, b.scale ?? 0];
    return nullable(decimalResult(op === "MUL" ? x + y : Math.max(x, y), `${rtName(a)} ${op === "ADD" ? "plus" : op === "SUB" ? "minus" : "times"} ${rtName(b)}`, a, b), isNull);
  }
  const [x, y] = [a.bits ?? 64, b.bits ?? 64];
  if (a.signed !== b.signed && (a.signed === false ? x : y) >= 64) {
    fail("E-TYPE", `Cannot combine ${rtName(a)} with ${rtName(b)}: mixing a signed integer with an unsigned integer of 64 bits or more has no valid result type (S14).`);
  }
  const bits = Math.max(x, y);
  return nullable(intRt(bits >= 64 ? bits : bits * 2, op === "SUB" || a.signed !== false || b.signed !== false), isNull);
}

export function quotientType(a: RType, b: RType): RType {
  if (!numbers("Division", a, b)) return ANY;
  if (a.kind === "float" || b.kind === "float" || (a.kind !== "decimal" && b.kind !== "decimal")) return nullable(FLOAT, a.nullable || b.nullable);
  return nullable(decimalResult((a.kind === "decimal" ? a : b).scale ?? 0, "The quotient", a, b));
}

export function negatedType(a: RType): RType {
  if (!numbers("neg", a) || a.kind !== "int" || a.signed !== false) return a;
  return nullable(intRt(nextBits(a.bits ?? 64), true), a.nullable);
}

export function absoluteType(a: RType): RType {
  return numbers("abs", a) && a.kind === "int" ? nullable(intRt(a.bits ?? 64, false), a.nullable) : a;
}

export function widenedType(a: RType): RType {
  if (!numbers("widen", a)) return ANY;
  if (a.kind === "decimal") return nullable(t.Decimal(((digits) => (digits <= 9 ? 18 : digits <= 18 ? 38 : 76))(a.bits ?? 38), a.scale ?? 0).rt, a.nullable);
  return nullable(a.kind === "float" ? FLOAT : intRt(nextBits(a.bits ?? 64), a.signed !== false), a.nullable);
}

export function powerType(a: RType, exponent: RType): RType {
  return numbers("pow", a, exponent) ? nullable(FLOAT, a.nullable || exponent.nullable) : ANY;
}

export function sumType(a: RType): RType {
  if (a.kind === "bool") return UINT64;
  if (!numbers("sum", a)) return ANY;
  if (a.kind === "int") return intRt(Math.max(a.bits ?? 64, 64), a.signed !== false);
  return a.kind === "decimal" ? t.Decimal((a.bits ?? 38) > 38 ? 76 : 38, a.scale ?? 0).rt : FLOAT;
}

export const zoneOf = (rt: RType): string | undefined => /'([^']*)'\)$/.exec(rt.text)?.[1];

export const stepPrecision = (step: Duration): number =>
  step.kind === "fixed" ? 9 - /0*$/.exec(step.ns.slice(-9).padStart(9, "0"))![0].length : 0;

export function bucketRt(inRt: RType, step: Duration, tzOpt?: string, isFloor = false): RType {
  const digits = stepPrecision(step);
  if (inRt.kind === "date") {
    return nullable(t.DateTime64(digits, tzOpt ?? "UTC").rt, isFloor && inRt.nullable);
  }
  if (inRt.kind === "time") {
    if (isFloor) return nullable(inRt, inRt.nullable);
    if (digits > (inRt.precision ?? 0)) return t.DateTime64(digits, zoneOf(inRt)).rt;
    return nullable(inRt, false);
  }
  return nullable(inRt, isFloor && inRt.nullable);
}

export const arrayOf = (item: RType): RType =>
  Object.freeze({ kind: "array", nullable: false, text: item.kind === "any" || !item.text ? "" : `Array(${item.nullable ? `Nullable(${item.text})` : item.text})`, item: item.text ? item : ANY });

/**
 * Checks whether a temporal-to-temporal cast (`date`/`time` -> `date`/`time`) has an exact, zone-explicit,
 * non-wrapping lowering across ClickHouse SQL, `toLocal()`, and the reference interpreter (S15, A18, decision 0171).
 * Returns `undefined` when allowed, or the exact refusal reason for `E-CAPABILITY`.
 */
export function temporalCastRefusal(from: RType, to: RType): string | undefined {
  if (from.text === to.text) return undefined;
  const fromTz = zoneOf(from);
  const toTz = zoneOf(to);
  if (from.kind === "date" && to.kind === "date") {
    return from.text === "Date" && to.text === "Date32"
      ? undefined
      : "ClickHouse silently wraps out-of-range Date32 values when casting to Date";
  }
  if (from.kind === "time" && to.kind === "date") {
    if (to.text === "Date") {
      return "ClickHouse silently clamps pre-1970 and wraps post-2149 values when casting to Date; cast to Date32 instead";
    }
    return fromTz !== undefined
      ? undefined
      : "Calendar date depends on a time zone (S15); attach a zone with cast(t.DateTime('zone')) first";
  }
  if (from.kind === "date" && to.kind === "time") {
    if (toTz === undefined) {
      return "Target timestamp type requires an explicit time zone (S15) so midnight does not depend on session_timezone";
    }
    if (!to.text.startsWith("DateTime64")) {
      return from.text === "Date"
        ? undefined
        : "ClickHouse silently wraps out-of-range Date32 values when casting to DateTime; cast to DateTime64(0, 'zone') instead";
    }
    return undefined;
  }
  if (from.kind === "time" && to.kind === "time") {
    if (fromTz !== undefined && toTz === undefined) {
      return `Cannot strip an explicit time zone when casting ${from.text} to ${to.text} (S15); specify a time zone on the target type`;
    }
    const fp = from.precision ?? 0;
    const tp = to.precision ?? 0;
    const from64 = from.text.startsWith("DateTime64");
    const to64 = to.text.startsWith("DateTime64");
    if (from64 && !to64) {
      return fp > 0 ? `Casting ${from.text} to ${to.text} drops sub-second digits` : undefined;
    }
    if (from64 && to64 && tp < fp) {
      return `Narrowing ${from.text} to ${to.text} truncates sub-second digits; target precision must be >= ${fp}`;
    }
    return undefined;
  }
  return "unsupported conversion";
}
