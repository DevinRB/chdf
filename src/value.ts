// Literals: from a JavaScript value to canonical text (spec §3.1 rules 3 and 4),
// and from canonical text to what goes on the wire. Strict by design (S15, S23, S25).

import { fail, nearest } from "./errors.ts";
import type { RType } from "./types.ts";

export type Canonical = string | null | readonly Canonical[];

function integer(value: unknown, rt: RType, what: string): string {
  let n: bigint;
  if (typeof value === "bigint") n = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) n = BigInt(value);
  else {
    return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a safe integer.`, {
      suggestion: "Pass a bigint, or cast the column if a fraction is intended (S23).",
    });
  }
  const bits = BigInt(rt.bits ?? 64);
  const min = rt.signed === false ? 0n : -(1n << (bits - 1n));
  const max = rt.signed === false ? (1n << bits) - 1n : (1n << (bits - 1n)) - 1n;
  if (n < min || n > max) fail("E-TYPE", `${n} does not fit in ${rt.text} (S23).`);
  return n.toString();
}

function decimal(value: unknown, rt: RType, what: string): string {
  const scale = rt.scale ?? 0;
  let text: string;
  if (typeof value === "bigint") text = value.toString();
  else if (typeof value === "number" && Number.isSafeInteger(value)) text = String(value);
  else if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) text = value;
  else {
    return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not exact decimal text.`, {
      suggestion: 'Write a fractional decimal as text, such as "0.5" (S23).',
    });
  }
  const [whole = "0", fraction = ""] = text.split(".");
  if (fraction.length > scale) fail("E-TYPE", `${text} has more than the ${scale} fractional digits of ${rt.text} (S23).`);
  return scale === 0 ? whole : `${whole}.${fraction.padEnd(scale, "0")}`;
}

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** Ticks since the epoch at the type's precision. A string must carry a zone designator (S15). */
function instant(value: unknown, rt: RType, what: string): string {
  const precision = rt.precision ?? 0;
  const scale = 10n ** BigInt(precision);
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) fail("E-TYPE", `${what}: an invalid Date.`);
    const ticks = BigInt(ms) * scale;
    if (ticks % 1000n !== 0n) fail("E-TYPE", `${value.toISOString()} has more precision than ${rt.text}.`);
    return (ticks / 1000n).toString();
  }
  const m = typeof value === "string" ? INSTANT.exec(value) : null;
  if (!m) return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a timestamp.`);
  const [, y, mo, d, h, mi, s = "00", fraction = "", zone] = m;
  if (zone === undefined) {
    return fail("E-TYPE", `${show(value)} has no zone designator, so it names no instant (S15).`, {
      suggestion: `Write ${JSON.stringify(`${value}Z`)} if it is UTC.`,
    });
  }
  const utc = Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +s);
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 19) !== `${y}-${mo}-${d}T${h}:${mi}:${s}`) {
    fail("E-TYPE", `${show(value)} is not a calendar date and time.`);
  }
  const offsetMinutes = zone === "Z" ? 0 : (zone[0] === "-" ? -1 : 1) * (+zone.slice(1, 3) * 60 + +zone.slice(-2));
  const seconds = BigInt(utc / 1000) - BigInt(offsetMinutes * 60);
  if (fraction.length > precision && /[1-9]/.test(fraction.slice(precision))) {
    fail("E-TYPE", `${show(value)} has more precision than ${rt.text}.`);
  }
  return (seconds * scale + BigInt(fraction.slice(0, precision).padEnd(precision, "0") || "0")).toString();
}

function day(value: unknown, rt: RType, what: string): string {
  const m = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!m) return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a calendar date (S15).`);
  const utc = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!);
  if (new Date(utc).toISOString().slice(0, 10) !== value) fail("E-TYPE", `${show(value)} is not a calendar date.`);
  return String(utc / 86_400_000);
}

const show = (value: unknown): string => (typeof value === "bigint" ? `${value}n` : typeof value === "string" ? JSON.stringify(value) : String(value));

/** The one canonical spelling of `value` as a `rt`, or an error that says why not. */
export function canonical(value: unknown, rt: RType, what = "The column"): string {
  switch (rt.kind) {
    case "int":
      return integer(value, rt, what);
    case "decimal":
      return decimal(value, rt, what);
    case "float":
      if (typeof value !== "number") return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a number.`);
      return Number.isNaN(value) ? "NaN" : value === Infinity ? "Infinity" : value === -Infinity ? "-Infinity" : String(value);
    case "bool":
      if (typeof value !== "boolean") return fail("E-TYPE", `${what} is Bool, and ${show(value)} is not a boolean.`);
      return String(value);
    case "enum": {
      const labels = rt.labels ?? [];
      if (typeof value === "string" && labels.includes(value)) return value;
      const near = typeof value === "string" ? nearest(value, labels) : undefined;
      return fail("E-VALUE", `${show(value)} is not a label of ${what.toLowerCase()}: ${labels.join(", ")} (S25).`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
    case "time":
      return instant(value, rt, what);
    case "date":
      return day(value, rt, what);
    case "string":
    case "uuid":
    case "ip":
      if (typeof value !== "string") return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a string.`);
      return value;
    default:
      return fail("E-TYPE", `${what} has type ${rt.text || "unknown"}, which takes no literal here.`, {
        suggestion: "Give the frame a schema with tableRef(database, table, columns).",
      });
  }
}
