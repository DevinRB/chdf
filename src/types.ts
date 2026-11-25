// Run-time types: the `t` descriptors, and the coarse type model the builder and
// the compiler share. The static types live in spec/contracts.ts; this file is
// what they mean at run time. It is a first cut of the type table (spec §6.1).

import { fail } from "./errors.ts";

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
  /** Suggested values. They complete and never restrict. */
  readonly hint?: readonly string[];
  readonly item?: RType;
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

function zone(tz: string): string {
  if (typeof tz !== "string" || !TZ.test(tz)) fail("E-TYPE", `${JSON.stringify(tz)} is not a time-zone name.`);
  return `'${tz}'`;
}

/** A string literal inside type text, as the server writes one. */
export function quoteLabel(label: string): string {
  if (typeof label !== "string") fail("E-TYPE", `An Enum label must be a string, not ${typeof label}.`);
  return `'${label.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Text outside the modelled subset: letters, digits and type punctuation only, with balanced parentheses (L8). */
function checkTypeText(text: string): string {
  if (typeof text !== "string" || !/^[A-Za-z][A-Za-z0-9_ ,()'=.\-/+]*$/.test(text)) {
    fail("E-TYPE", `${JSON.stringify(text)} is not a type.`);
  }
  let depth = 0;
  for (const ch of text) {
    if (ch === "(") depth++;
    if (ch === ")" && --depth < 0) break;
  }
  if (depth !== 0) fail("E-TYPE", `${JSON.stringify(text)} has unbalanced parentheses.`);
  return text;
}

export const t = Object.freeze({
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
    if (labels.length === 0) fail("E-TYPE", "An Enum needs at least one label.");
    if (new Set(labels).size !== labels.length) fail("E-TYPE", "Enum labels must be distinct.");
    const members = labels.map((label, i) => `${quoteLabel(label)} = ${i + 1}`).join(", ");
    return spec(`Enum${labels.length <= 127 ? 8 : 16}(${members})`, { kind: "enum", labels: Object.freeze([...labels]) });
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
    return spec(`Map(${key.text}, ${value.text})`, { kind: "map", item: value.rt });
  },
  opaque(typeText: string): TypeSpecImpl {
    return spec(checkTypeText(typeText), { kind: "opaque" });
  },
});

export const ANY: RType = Object.freeze({ kind: "any", nullable: true, text: "" });
export const BOOL: RType = t.Bool.rt;
export const FLOAT: RType = t.Float64.rt;
export const UINT64: RType = t.UInt64.rt;

export const nullable = (rt: RType, on = true): RType => (rt.nullable === on ? rt : Object.freeze({ ...rt, nullable: on }));
export const isNumeric = (rt: RType): boolean => rt.kind === "int" || rt.kind === "float" || rt.kind === "decimal" || rt.kind === "any";

/** Whether two types may be compared (contracts: `Peer`). */
export function comparable(a: RType, b: RType): boolean {
  if (a.kind === "any" || b.kind === "any") return true;
  const family = (k: Kind) => (k === "int" || k === "float" || k === "decimal" ? "number" : k === "enum" ? "string" : k === "date" ? "time" : k);
  return family(a.kind) === family(b.kind);
}
