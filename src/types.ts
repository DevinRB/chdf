// Run-time types: the `t` descriptors, and the coarse type model the builder and
// the compiler share. The static types live in spec/contracts.ts; this file is
// what they mean at run time. It is a first cut of the type table (spec §6.1).

import { typeText } from "./classify.ts";
import { fail } from "./errors.ts";
import { strict } from "./takes.ts";

export type Kind =
  | "bool" | "int" | "float" | "decimal" | "string" | "enum" | "date" | "time"
  | "uuid" | "ip" | "array" | "map" | "opaque" | "any";

/** What the builder and the compiler know about a value's type. */
export interface RType {
  readonly kind: Kind;
  readonly nullable: boolean;
  /** The server type with `Nullable` and `LowCardinality` removed: the type of a parameter beside it (S25). */
  readonly text: string;
  /** Integers. */
  readonly bits?: number;
  readonly signed?: boolean;
  /** Decimals. */
  readonly scale?: number;
  /** `DateTime` is 0. */
  readonly precision?: number;
  /** A closed domain (spec §4.2): Enum labels. */
  readonly labels?: readonly string[];
  /** A declared list (spec §4.2), in canonical text: suggested values. They complete, they advise, and they never restrict. */
  readonly hint?: readonly string[];
  /** The day the catalog snapshot this type came from was pulled, which `E-VALUE` names (spec §4.5). */
  readonly pulled?: string;
  readonly item?: RType;
  /** A `Map`: the type of its keys. `item` is the type of its values. */
  readonly key?: RType;
}

/** A server type as a value. `text` is the declared type; `rt` is what the client models. */
export interface TypeSpecImpl {
  readonly text: string;
  readonly suggested?: readonly string[];
  readonly rt: RType;
}

const spec = (text: string, rt: Omit<RType, "nullable" | "text">, suggested?: readonly string[]): TypeSpecImpl =>
  Object.freeze({ text, ...(suggested ? { suggested } : {}), rt: Object.freeze({ nullable: false, text, ...rt }) });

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
  Enum(...labels: readonly string[]): TypeSpecImpl {
    return enumOf(labels.map((label, i) => [label, i + 1]));
  },
  /** A `String` with suggested values. The server type is still `String`. */
  Hint(...values: readonly string[]): TypeSpecImpl {
    return spec("String", { kind: "string", hint: Object.freeze([...values]) }, Object.freeze([...values]));
  },
  Nullable(inner: TypeSpecImpl): TypeSpecImpl {
    if (inner.rt.nullable) fail("E-TYPE", "The server has no Nullable(Nullable(T)).");
    if (inner.rt.kind === "array" || inner.rt.kind === "map") fail("E-TYPE", `The server has no Nullable(${inner.text}).`);
    return Object.freeze({ ...inner, text: `Nullable(${inner.text})`, rt: Object.freeze({ ...inner.rt, nullable: true }) });
  },
  /** Changes storage, not values: the client type is the inner one. */
  LowCardinality(inner: TypeSpecImpl): TypeSpecImpl {
    return Object.freeze({ ...inner, text: `LowCardinality(${inner.text})` });
  },
  Array(item: TypeSpecImpl): TypeSpecImpl {
    return spec(`Array(${item.text})`, { kind: "array", item: item.rt });
  },
  Map(key: TypeSpecImpl, value: TypeSpecImpl): TypeSpecImpl {
    return spec(`Map(${key.text}, ${value.text})`, { kind: "map", key: key.rt, item: value.rt });
  },
  /** A type outside the modelled subset. Its text passes the type grammar (L8). */
  opaque(text: string): TypeSpecImpl {
    return spec(typeText(text), { kind: "opaque" });
  },
};
// What each constructor takes, as the contracts give it. `Enum` and `Hint` take many.
strict(specs, { Decimal: 2, FixedString: 1, DateTime: 1, DateTime64: 2, Nullable: 1, LowCardinality: 1, Array: 1, Map: 2, opaque: 1 });
export const t = Object.freeze(specs);

export const ANY: RType = Object.freeze({ kind: "any", nullable: true, text: "" });
export const BOOL: RType = t.Bool.rt;
export const FLOAT: RType = t.Float64.rt;
export const UINT64: RType = t.UInt64.rt;

export const nullable = (rt: RType, on = true): RType => (rt.nullable === on ? rt : Object.freeze({ ...rt, nullable: on }));
export const isNumeric = (rt: RType): boolean => rt.kind === "int" || rt.kind === "float" || rt.kind === "decimal" || rt.kind === "any";

/**
 * Whether two types may be compared (contracts: `Peer`). An integer compares with every number, but a decimal and a
 * float do not compare with each other, and a `Date` does not compare with a `DateTime` (S27): each needs a cast.
 */
export function comparable(a: RType, b: RType): boolean {
  if (a.kind === "any" || b.kind === "any") return true;
  // Two arrays compare when what they hold compares, and two maps when their keys and their values do. A tuple is
  // opaque here, and records nothing of what it holds.
  if (a.kind === "array" && b.kind === "array") return !a.item || !b.item || comparable(a.item, b.item);
  if (a.kind === "map" && b.kind === "map") return !a.key || !b.key || !a.item || !b.item || (comparable(a.key, b.key) && comparable(a.item, b.item));
  if (a.kind === b.kind) return true;
  return /^(int (float|decimal)|(float|decimal) int|string enum|enum string)$/.test(`${a.kind} ${b.kind}`);
}

/** The kinds a key of a join may have: those a server compares, as a key, as `eq` does, a float once it is normalized. */
const KEY_KINDS = /^(bool|int|float|decimal|string|enum|date|time|uuid|ip)$/;

/**
 * The type both keys of a join are brought to before they are compared, where their types differ (S6, S27): "" where they need
 * nothing, two floats included, which the printer writes as `Float64`; and nothing where no lowering is built yet. Two integers are
 * brought to the narrowest type that holds every value of both, which is exact; an unsigned integer of 256 bits beside a signed
 * one has none.
 */
export function keyCast(a: RType, b: RType): string | undefined {
  // A server joins an array, a map or a tuple by its bits, where eq compares what it holds: 0 and -0, NaN (S27).
  if (!KEY_KINDS.test(a.kind) || !KEY_KINDS.test(b.kind)) return undefined;
  if (a.text === b.text || (a.kind === "float" && b.kind === "float")) return "";
  if (a.kind !== "int" || b.kind !== "int") return undefined;
  const bits = Math.max(a.bits!, b.bits!);
  if (a.signed === b.signed) return `${a.signed ? "Int" : "UInt"}${bits}`;
  const unsigned = a.signed ? b : a;
  const wide = Math.max(bits, unsigned.bits! * 2);
  return wide <= 256 ? `Int${wide}` : undefined;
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
