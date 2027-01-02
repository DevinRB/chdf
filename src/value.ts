// Literals and durations: from what a user writes to the one canonical spelling
// of the value (spec §3.1 rules 3 and 4). Strict by design (S15, S23, S25): a
// value the type cannot hold is refused here, not altered by the server.

import type { Duration, FixedDuration } from "../spec/contracts.ts";
import { illFormed } from "./classify.ts";
import { canonicalIpv6, formatDecimal, IPV4_RE, isDateValue, isDecimalValue, isInstantValue, isValidUtf8, scaleInstantTicksExact } from "./dtype.ts";
import { fail, nearest } from "./errors.ts";
import type { RType } from "./types.ts";

export type Canonical = string | null | readonly Canonical[];

let valUtf8Enc: TextEncoder | undefined;
let valUtf8Dec: TextDecoder | undefined;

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
  else if (isDecimalValue(value)) text = formatDecimal(value.unscaled, value.scale);
  else {
    return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not exact decimal text.`, {
      suggestion: 'Write a fractional decimal as text, such as "0.5" (S23).',
    });
  }
  // One spelling (rule 4): no leading zeros, exactly `scale` fractional digits, and no negative zero.
  const negative = text.startsWith("-");
  const [digits = "0", decimals = ""] = (negative ? text.slice(1) : text).split(".");
  const whole = digits.replace(/^0+(?=\d)/, "");
  const fraction = decimals.replace(/0+$/, "");
  if (fraction.length > scale) fail("E-TYPE", `${text} has more than the ${scale} fractional digits of ${rt.text} (S23).`);
  if (rt.bits !== undefined && whole !== "0" && whole.length + scale > rt.bits) fail("E-TYPE", `${text} does not fit in ${rt.text} (S23).`);
  const out = scale === 0 ? whole : `${whole}.${fraction.padEnd(scale, "0")}`;
  return negative && /[1-9]/.test(out) ? `-${out}` : out;
}

/** The shortest text that reads back as the same float, at the width of the type. */
function float(value: unknown, rt: RType, what: string): string {
  if (typeof value !== "number") return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a number.`);
  let n = value;
  if (rt.bits === 32 && Number.isFinite(value)) {
    const single = Math.fround(value);
    if (!Number.isFinite(single)) fail("E-TYPE", `${value} does not fit in ${rt.text}.`);
    for (let digits = 1; digits <= 9; digits++) {
      n = Number(single.toPrecision(digits));
      if (Math.fround(n) === single) break;
    }
    if (Object.is(single, -0)) n = -0;
  }
  // `String(-0)` is "0", which does not read back as -0.
  return Object.is(n, -0) ? "-0" : String(n);
}

const POW10: readonly bigint[] = [1n, 10n, 100n, 1_000n, 10_000n, 100_000n, 1_000_000n, 10_000_000n, 100_000_000n, 1_000_000_000n];
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** Ticks since the epoch at the type's precision. A string must carry a zone designator (S15). */
function instant(value: unknown, rt: RType, what: string): string {
  const ticks = instantTicks(value, rt, what);
  // `DateTime` is unsigned 32-bit seconds and `DateTime64` signed 64-bit ticks. Past either the server saturates, and
  // it clamps a text outside the range without a word, so the refusal is made here. An instant is sent as text with a
  // four-digit year (src/wire.ts), so a `DateTime64` is also held to the years 1 to 9999.
  const second = POW10[rt.precision ?? 0] ?? 10n ** BigInt(rt.precision ?? 0);
  const least = (a: bigint, b: bigint): bigint => (a < b ? a : b);
  const [min, max] = rt.text.startsWith("DateTime64") ? [-least(1n << 63n, 62_135_596_800n * second), least((1n << 63n) - 1n, 253_402_300_800n * second - 1n)] : [0n, (1n << 32n) - 1n];
  if (ticks < min || ticks > max) fail("E-TYPE", `${show(value)} is outside the range of ${rt.text}.`);
  return ticks.toString();
}

function instantTicks(value: unknown, rt: RType, what: string): bigint {
  const precision = rt.precision ?? 0;
  const scale = POW10[precision] ?? 10n ** BigInt(precision);
  if (isInstantValue(value)) {
    const scaled = scaleInstantTicksExact(value.ticks, value.precision, precision);
    if (scaled === undefined) {
      fail("E-TYPE", `${show(value)} has more precision than ${rt.text}.`, {
        suggestion:
          precision === 0
            ? `Truncate sub-second precision, pass an ISO string without fractional seconds, or cast the column to DateTime64(${value.precision}).`
            : `Truncate to ${precision} fractional second digit${precision === 1 ? "" : "s"}, or cast the column to DateTime64(${value.precision}).`,
      });
    }
    return scaled;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) fail("E-TYPE", `${what}: an invalid Date.`);
    const ticks = BigInt(ms) * scale;
    if (ticks % 1000n !== 0n) {
      const iso = value.toISOString();
      fail("E-TYPE", `${iso} has more precision than ${rt.text}.`, {
        suggestion:
          precision === 0
            ? `Use now() for the current server timestamp, pass an ISO string without milliseconds (e.g. ${JSON.stringify(`${iso.slice(0, 19)}Z`)}), or truncate milliseconds on the Date.`
            : `Use now() for the current server timestamp, truncate the Date to ${precision} fractional second digit${precision === 1 ? "" : "s"}, or cast the column to DateTime64(3).`,
      });
    }
    return ticks / 1000n;
  }
  const m = typeof value === "string" ? INSTANT.exec(value) : null;
  if (!m) return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a timestamp.`);
  const [, y, mo, d, h, mi, s = "00", fraction = "", zone] = m;
  if (zone === undefined) {
    return fail("E-TYPE", `Timestamp ${show(value)} is missing a time zone designator and does not identify an exact instant (S15).`, {
      suggestion: `Append "Z" for UTC, e.g. ${JSON.stringify(`${value}Z`)}.`,
    });
  }
  // Exact Gregorian calendar check + Howard Hinnant's days-from-civil (handles years 0000..9999 without Date allocation).
  const yy = +y!;
  const moNum = +mo!;
  const dd = +d!;
  const hh = +h!;
  const miNum = +mi!;
  const ss = +s;
  const leap = (yy % 4 === 0 && yy % 100 !== 0) || yy % 400 === 0;
  const dim = moNum === 2 ? (leap ? 29 : 28) : (moNum === 4 || moNum === 6 || moNum === 9 || moNum === 11 ? 30 : 31);
  if (moNum < 1 || moNum > 12 || dd < 1 || dd > dim || hh > 23 || miNum > 59 || ss > 59) {
    fail("E-TYPE", `${show(value)} is not a calendar date and time.`);
  }
  const adjY = yy - (moNum <= 2 ? 1 : 0);
  const era = Math.floor(adjY / 400);
  const yoe = adjY - era * 400;
  const doy = Math.floor((153 * (moNum + (moNum > 2 ? -3 : 9)) + 2) / 5) + dd - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  const utcSeconds = (era * 146_097 + doe - 719_468) * 86_400 + hh * 3600 + miNum * 60 + ss;
  const offsetMinutes = zone === "Z" ? 0 : (zone[0] === "-" ? -1 : 1) * (+zone.slice(1, 3) * 60 + +zone.slice(-2));
  const seconds = BigInt(utcSeconds) - BigInt(offsetMinutes * 60);
  if (fraction.length > precision && /[1-9]/.test(fraction.slice(precision))) {
    const needed = Math.min(9, fraction.replace(/0+$/, "").length);
    fail("E-TYPE", `${show(value)} has more precision than ${rt.text}.`, {
      suggestion:
        precision === 0
          ? `Use now() for the current server timestamp, pass an ISO string without fractional seconds (e.g. ${JSON.stringify(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`)}), or cast the column to DateTime64(${needed}).`
          : `Pass an ISO string with at most ${precision} fractional second digit${precision === 1 ? "" : "s"}, or cast the column to DateTime64(${needed}).`,
    });
  }
  return seconds * scale + BigInt(fraction.slice(0, precision).padEnd(precision, "0") || "0");
}

function day(value: unknown, rt: RType, what: string): string {
  let days: number;
  if (isDateValue(value)) {
    days = value.days;
  } else {
    const m = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
    if (!m) return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a calendar date (S15).`);
    // `Date.UTC` reads a year from 0 to 99 as 1900 to 1999, so the date is set with the year in full (issue #144).
    const utc = new Date(Date.UTC(2000, 0, 1)).setUTCFullYear(+m[1]!, +m[2]! - 1, +m[3]!);
    if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== value) {
      fail("E-TYPE", `${show(value)} is not a calendar date.`);
    }
    days = utc / 86_400_000;
  }
  // `Date` is an unsigned 16-bit day number, 1970-01-01 to 2149-06-06; `Date32` is documented for 1900-01-01 to 2299-12-31.
  // Past either end the server saturates.
  if (rt.text === "Date" && (days < 0 || days > 65535)) {
    fail("E-TYPE", `${show(value)} is outside the range of Date.`, days >= -25567 && days <= 120529 ? { suggestion: "Use Date32 for dates outside 1970-01-01 to 2149-06-06." } : {});
  }
  if (rt.text === "Date32" && (days < -25567 || days > 120529)) {
    fail("E-TYPE", `${show(value)} is outside the range of Date32.`);
  }
  return String(days);
}

/** Text types. Each has one spelling too: a UUID in lower case, an address in its shortest form, a FixedString at its full width. */
function text(value: unknown, rt: RType, what: string): string {
  if (rt.kind === "string" && value instanceof Uint8Array) {
    if (value.byteLength > 0 && !isValidUtf8(value)) {
      fail("E-TYPE", `${what} contains non-UTF-8 binary Uint8Array bytes outside a top-level String/FixedString column; use externalTable() or insert({ format: "arrow" }).`);
    }
    value = (valUtf8Dec ??= new TextDecoder()).decode(value);
  }
  if (typeof value !== "string") return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a string.`);
  const refuse = (): never => fail("E-TYPE", `${what} has type ${rt.text}, but ${show(value)} is not a valid ${rt.text}.`);
  if (rt.kind === "uuid") return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : refuse();
  if (rt.kind === "ip") return (rt.text === "IPv4" ? (IPV4_RE.test(value) ? value : undefined) : canonicalIpv6(value)) ?? refuse();
  if (illFormed(value)) fail("E-TYPE", `${what}: string contains an unpaired UTF-16 surrogate and cannot be encoded as UTF-8.`);
  const fixed = /^FixedString\((\d+)\)$/.exec(rt.text);
  if (!fixed) return value;
  // The server pads a short value with NUL bytes, so the padded text is the value.
  const room = Number(fixed[1]) - (valUtf8Enc ??= new TextEncoder()).encode(value).length;
  if (room < 0) fail("E-TYPE", `${show(value)} is longer than the ${fixed[1]} bytes of ${rt.text}.`);
  return value + "\0".repeat(room);
}

const show = (value: unknown): string => {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "string") return JSON.stringify(value);
  if (value !== null && typeof value === "object") {
    const text = String(value);
    if (text !== "[object Object]") return text;
    const ctor = (value as { constructor?: { name?: string } }).constructor?.name;
    return ctor && ctor !== "Object" ? `${ctor} instance` : "an object";
  }
  return String(value);
};

/** The one canonical spelling of `value` as a `rt`, or an error that says why not. */
export function canonical(value: unknown, rt: RType, what = "The column"): Canonical {
  switch (rt.kind) {
    case "int":
    case "h3":
      return integer(value, rt, what);
    case "decimal":
      return decimal(value, rt, what);
    case "float":
      return float(value, rt, what);
    case "bool":
      if (typeof value !== "boolean") return fail("E-TYPE", `${what} is Bool, and ${show(value)} is not a boolean.`);
      return String(value);
    case "enum": {
      const labels = rt.labels ?? [];
      if (typeof value === "string" && labels.includes(value)) return value;
      const near = typeof value === "string" ? nearest(value, labels) : undefined;
      // A label the server has and a snapshot lacks is a stale snapshot, so the refusal names the day it was pulled (spec §4.5).
      const stale = rt.pulled ? ` The catalog snapshot was pulled on ${rt.pulled}: pull again if the label is newer.` : "";
      return fail("E-VALUE", `${show(value)} is not a label of ${what.toLowerCase()}: ${labels.join(", ")} (S25).${stale}`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
    case "time":
      return instant(value, rt, what);
    case "date":
      return day(value, rt, what);
    case "string":
    case "uuid":
    case "ip":
      return text(value, rt, what);
    case "geo": {
      const geo = rt.geo ?? rt.text;
      if (geo === "Geometry") {
        return fail("E-TYPE", `${what} is Geometry (a ClickHouse Variant) and cannot accept a bare JavaScript literal.`, {
          suggestion: "Construct a concrete geo literal (for example lit([lon, lat], t.Point)) and cast to t.Geometry, or parse WKT with geo.readWkt(...).",
        });
      }
      const pointRt: RType = { kind: "tuple", nullable: false, text: "Tuple(Float64, Float64)", elements: [{ kind: "float", nullable: false, text: "Float64", bits: 64 }, { kind: "float", nullable: false, text: "Float64", bits: 64 }] };
      const ringRt: RType = { kind: "array", nullable: false, text: "Array(Tuple(Float64, Float64))", item: pointRt };
      const polyRt: RType = { kind: "array", nullable: false, text: "Array(Array(Tuple(Float64, Float64)))", item: ringRt };
      const mpolyRt: RType = { kind: "array", nullable: false, text: "Array(Array(Array(Tuple(Float64, Float64))))", item: polyRt };
      const target =
        geo === "Point" ? pointRt
        : geo === "Ring" || geo === "LineString" || geo === "MultiPoint" ? ringRt
        : geo === "Polygon" || geo === "MultiLineString" ? polyRt
        : mpolyRt;
      return canonical(value, target, what);
    }
    case "array": {
      if (!Array.isArray(value)) return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not an array.`);
      const item = rt.item;
      if (!item || !item.text || item.kind === "json" || item.kind === "opaque" || item.kind === "any") {
        return fail("E-TYPE", `${what} has type ${rt.text} and cannot accept a bare JavaScript array literal.`, {
          suggestion: "Pass an array of supported element literals, or construct the value with a ClickHouse expression such as fn.array(...) or sql`...`.",
        });
      }
      const base: RType = item.nullable ? { ...item, nullable: false } : item;
      return Object.freeze(
        value.map((el, i): Canonical => {
          if (el === null || el === undefined) {
            if (!item.nullable) return fail("E-TYPE", `${what}[${i}] is ${item.text}, and ${el === null ? "null" : "undefined"} is not allowed (use t.Nullable(...)).`);
            return null;
          }
          return canonical(el, base, `${what}[${i}]`);
        }),
      );
    }
    case "tuple": {
      const elems = rt.elements;
      if (!elems || elems.length === 0) {
        return fail("E-TYPE", `${what} has composite type ${rt.text} and cannot accept a bare JavaScript literal.`, {
          suggestion: "Construct a Tuple with a ClickHouse expression such as fn.tuple(...) or sql`...`.",
        });
      }
      const hasAllNames = Boolean(
        rt.elementNames &&
        rt.elementNames.length === elems.length &&
        rt.elementNames.every((n): n is string => typeof n === "string"),
      );
      let rawItems: readonly unknown[];
      if (Array.isArray(value)) {
        if (value.length !== elems.length) {
          return fail("E-TYPE", `${what} is ${rt.text} (length ${elems.length}), but got an array of length ${value.length}.`);
        }
        rawItems = value;
      } else if (hasAllNames && value !== null && typeof value === "object") {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
          return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not an array or plain object.`);
        }
        const rec = value as Record<string, unknown>;
        const fieldNames = rt.elementNames as readonly string[];
        const allowed = new Set(fieldNames);
        for (const k of Object.keys(rec)) {
          if (!allowed.has(k)) {
            return fail("E-TYPE", `${what} has unexpected field ${JSON.stringify(k)} for ${rt.text} (expected fields: ${fieldNames.join(", ")}).`);
          }
        }
        const ordered: unknown[] = [];
        for (let i = 0; i < fieldNames.length; i++) {
          const field = fieldNames[i]!;
          if (Object.hasOwn(rec, field)) {
            ordered.push(rec[field]);
          } else if (elems[i]!.nullable) {
            ordered.push(null);
          } else {
            return fail("E-TYPE", `${what} is missing required field ${JSON.stringify(field)} for ${rt.text}.`);
          }
        }
        rawItems = ordered;
      } else {
        return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a tuple array${hasAllNames ? " or plain object" : ""}.`);
      }
      return Object.freeze(
        elems.map((elRt, i): Canonical => {
          const el = rawItems[i];
          const label = rt.elementNames?.[i] ? `${what}.${rt.elementNames[i]}` : `${what}[${i}]`;
          if (el === null || el === undefined) {
            if (!elRt.nullable) return fail("E-TYPE", `${label} is ${elRt.text}, and ${el === null ? "null" : "undefined"} is not allowed (use t.Nullable(...)).`);
            return null;
          }
          const base: RType = elRt.nullable ? { ...elRt, nullable: false } : elRt;
          return canonical(el, base, label);
        }),
      );
    }
    case "map": {
      const keyRt = rt.key;
      const valRt = rt.item;
      if (!keyRt || !keyRt.text || !valRt || !valRt.text) {
        return fail("E-TYPE", `${what} has composite type ${rt.text} and cannot accept a bare JavaScript literal.`, {
          suggestion: "Construct a Map with a ClickHouse expression such as fn.map(k, v) or sql`...`.",
        });
      }
      if (keyRt.nullable) {
        return fail("E-TYPE", `${what} has Nullable Map key type ${keyRt.text}, which ClickHouse does not allow.`);
      }
      if (
        keyRt.kind === "json" || keyRt.kind === "opaque" || keyRt.kind === "any" ||
        valRt.kind === "json" || valRt.kind === "opaque" || valRt.kind === "any"
      ) {
        return fail("E-TYPE", `${what} has composite type ${rt.text} and cannot accept a bare JavaScript literal.`, {
          suggestion: "Construct a Map with a ClickHouse expression such as fn.map(k, v) or sql`...`.",
        });
      }
      let rawEntries: readonly (readonly [unknown, unknown])[];
      if (value instanceof Map) {
        rawEntries = [...value.entries()];
      } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
          return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a plain object or Map.`);
        }
        if (
          keyRt.kind === "int" || keyRt.kind === "h3" || keyRt.kind === "float" || keyRt.kind === "bool" ||
          keyRt.kind === "array" || keyRt.kind === "tuple" || keyRt.kind === "map"
        ) {
          return fail("E-TYPE", `${what} has non-string Map key type ${keyRt.text}, and a plain JavaScript object only has string keys.`, {
            suggestion: "Pass a JavaScript Map instance such as new Map([[key, value]]) instead of a plain object.",
          });
        }
        rawEntries = Object.entries(value as Record<string, unknown>);
      } else {
        return fail("E-TYPE", `${what} is ${rt.text}, and ${show(value)} is not a plain object or Map.`);
      }
      const baseVal: RType = valRt.nullable ? { ...valRt, nullable: false } : valRt;
      const seenKeys = new Set<string>();
      const out: (readonly [Canonical, Canonical])[] = [];
      for (let i = 0; i < rawEntries.length; i++) {
        const [rawK, rawV] = rawEntries[i]!;
        if (rawK === null || rawK === undefined) {
          return fail("E-TYPE", `${what} key[${i}] is ${keyRt.text}, and null/undefined is not allowed as a Map key.`);
        }
        const ck = canonical(rawK, keyRt, `${what} key[${i}]`);
        const kId = JSON.stringify(ck);
        if (seenKeys.has(kId)) {
          return fail("E-TYPE", `${what} contains duplicate Map key ${show(rawK)}.`);
        }
        seenKeys.add(kId);
        let cv: Canonical;
        if (rawV === null || rawV === undefined) {
          if (!valRt.nullable) return fail("E-TYPE", `${what}[${show(rawK)}] is ${valRt.text}, and ${rawV === null ? "null" : "undefined"} is not allowed (use t.Nullable(...)).`);
          cv = null;
        } else {
          cv = canonical(rawV, baseVal, `${what}[${show(rawK)}]`);
        }
        out.push(Object.freeze([ck, cv] as const));
      }
      return Object.freeze(out);
    }
    case "json":
      return fail("E-TYPE", `${what} has composite type ${rt.text} and cannot accept a bare JavaScript literal.`, {
        suggestion: "Construct a JSON value with a ClickHouse expression such as lit('{...}', t.String).cast(t.JSON) or sql`...`.",
      });
    case "opaque":
      return fail(
        "E-TYPE",
        rt.text
          ? `${what} has opaque type ${rt.text} and cannot accept a bare JavaScript literal.`
          : `${what} has an unknown opaque type and cannot accept a bare JavaScript literal.`,
        {
          suggestion: rt.text
            ? "Construct the value with a ClickHouse expression via fn.<name>(...) or sql`...`, or cast an expression with .as(type)."
            : "Type the expression with .as(type) first, or pass an explicit lit(value, type).",
        },
      );
    default:
      return fail("E-TYPE", `${what} has type unknown and cannot accept a literal here.`, {
        suggestion: "Give the frame a schema with tableRef(database, table, columns), or pass an explicit lit(value, type).",
      });
  }
}

function parseDecParts(text: string): { neg: boolean; whole: string; frac: string } | null {
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) return null;
  const whole = m[2]!.replace(/^0+(?=\d)/, "");
  const frac = (m[3] ?? "").replace(/0+$/, "");
  const zero = whole === "0" && frac === "";
  return { neg: !zero && Boolean(m[1]), whole, frac };
}

/** Exact order comparison of two canonical values of `rt`, or null if unordered / NaN. */
export function compareCanonical(a: string, b: string, rt: RType): number | null {
  try {
    if (rt.kind === "int" || rt.kind === "h3" || rt.kind === "date" || rt.kind === "time") {
      const ba = BigInt(a);
      const bb = BigInt(b);
      return ba < bb ? -1 : ba > bb ? 1 : 0;
    }
    if (rt.kind === "decimal") {
      const pa = parseDecParts(a);
      const pb = parseDecParts(b);
      if (!pa || !pb) return null;
      if (pa.neg !== pb.neg) return pa.neg ? -1 : 1;
      const sign = pa.neg ? -1 : 1;
      if (pa.whole.length !== pb.whole.length) return (pa.whole.length < pb.whole.length ? -1 : 1) * sign;
      if (pa.whole !== pb.whole) return (pa.whole < pb.whole ? -1 : 1) * sign;
      const len = Math.max(pa.frac.length, pb.frac.length);
      const fa = pa.frac.padEnd(len, "0");
      const fb = pb.frac.padEnd(len, "0");
      return fa === fb ? 0 : (fa < fb ? -1 : 1) * sign;
    }
    if (rt.kind === "float") {
      const na = Number(a);
      const nb = Number(b);
      if (Number.isNaN(na) || Number.isNaN(nb)) return null;
      return na < nb ? -1 : na > nb ? 1 : 0;
    }
    if (rt.kind === "string" || rt.kind === "uuid" || rt.kind === "ip") {
      return a < b ? -1 : a > b ? 1 : 0;
    }
    return null;
  } catch {
    return null;
  }
}

/** Safely compile an RE2 pattern to a JS RegExp when syntax is compatible, returning undefined otherwise. */
export function compileSafeRegex(pattern: string): RegExp | undefined {
  let pat = pattern;
  let flags = "";
  const m = /^\(\?([ims-]+)\)/.exec(pat);
  if (m) {
    pat = pat.slice(m[0].length);
    for (const ch of m[1]!) {
      if (ch === "-") break;
      if (ch === "i" || ch === "m" || ch === "s") flags += ch;
    }
  }
  try {
    return new RegExp(pat, flags);
  } catch {
    return undefined;
  }
}

// ---- durations (spec §3.1 rule 4) ---------------------------------------------

const SECOND = 10n ** 9n;
const NS: Readonly<Record<string, bigint>> = { ns: 1n, us: 1_000n, ms: 1_000_000n, s: SECOND, m: 60n * SECOND, h: 3_600n * SECOND, d: 86_400n * SECOND, w: 604_800n * SECOND };
const MONTHS: Readonly<Record<string, bigint>> = { mo: 1n, q: 3n, y: 12n };
const SUFFIX: Readonly<Record<string, string>> = {
  nanosecond: "ns", microsecond: "us", millisecond: "ms", second: "s", minute: "m", hour: "h", day: "d", week: "w", month: "mo", quarter: "q", year: "y",
};

/**
 * The one form of a length of time, so that `"5m"`, `[5, "minute"]` and `"300s"` are the same
 * value and hash alike. A fixed length is whole nanoseconds and a calendar length whole months,
 * worked out in integers: `"1.5h"` is exact, and `"0.5ns"` is refused, not rounded.
 */
export function duration(input: unknown): Duration {
  const refuse = (why: string): never =>
    fail("E-TYPE", `${Array.isArray(input) ? `[${input.map(show).join(", ")}]` : show(input)} is not a duration: ${why}.`, { suggestion: 'Write "5m" or [5, "minute"].' });
  let amount: string | undefined;
  let unit: string | undefined;
  if (typeof input === "string") {
    [, amount, unit] = /^(\d+(?:\.\d+)?)(ns|us|ms|s|m|h|d|w|mo|q|y)$/.exec(input) ?? [];
  } else if (Array.isArray(input) && input.length === 2 && typeof input[0] === "number" && typeof input[1] === "string" && Object.hasOwn(SUFFIX, input[1])) {
    // The shortest text of the number is what its author wrote: 0.1 is one tenth.
    amount = /^\d+(\.\d+)?$/.exec(String(input[0]))?.[0];
    unit = SUFFIX[input[1]];
  }
  if (amount === undefined || unit === undefined) return refuse("expected a numeric amount followed by a unit");
  const [whole = "", fraction = ""] = amount.split(".");
  const months = MONTHS[unit];
  const scaled = BigInt(whole + fraction) * (months ?? NS[unit]!);
  const divisor = 10n ** BigInt(fraction.length);
  if (scaled % divisor !== 0n) return refuse(months === undefined ? "must be a whole number of nanoseconds" : "must be a whole number of months");
  const n = scaled / divisor;
  if (n === 0n) return refuse("duration must be greater than zero");
  if (months === undefined) return Object.freeze({ kind: "fixed", ns: n.toString() });
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) return refuse("duration exceeds maximum safe integer");
  return Object.freeze({ kind: "calendar", months: Number(n) });
}

/** Where a fixed length is required: a window, a tolerance, a TTL. A month has no fixed length. */
export function fixedDuration(input: unknown): FixedDuration {
  const made = duration(input);
  if (made.kind !== "fixed") return fail("E-TYPE", `${show(input)} is a calendar duration, but a fixed-length duration is required here.`, { suggestion: 'Use a fixed unit (ns, us, ms, s, m, h, d, or w), such as "30d".' });
  return made;
}

export const ZERO_FIXED_DURATION: FixedDuration = /* @__PURE__ */ Object.freeze({ kind: "fixed", ns: "0" });

/** Non-negative fixed duration (`0`, `"0s"`, `[0, "second"]`, or any positive fixed duration; decision 0193). */
export function nonNegativeFixedDuration(input: unknown): FixedDuration {
  if (input === 0) return ZERO_FIXED_DURATION;
  if (typeof input === "string" && /^0+(?:\.0+)?(ns|us|ms|s|m|h|d|w)$/.test(input)) return ZERO_FIXED_DURATION;
  if (Array.isArray(input) && input.length === 2 && input[0] === 0 && typeof input[1] === "string" && Object.hasOwn(SUFFIX, input[1]) && !(SUFFIX[input[1]]! in MONTHS)) {
    return ZERO_FIXED_DURATION;
  }
  return fixedDuration(input);
}

/** Validate `sample(rateOrRows, { offset? })` arguments into a canonical `SampleSpec` (decision 0193). */
export function parseSample(rateOrRows: unknown, options?: unknown): { readonly k: number; readonly offset?: number } {
  if (typeof rateOrRows !== "number" || !Number.isFinite(rateOrRows)) {
    fail("E-TYPE", `sample() rate or row count must be a finite number, got ${show(rateOrRows)}.`);
  }
  const k = (rateOrRows as number) + 0;
  if (!((k > 0 && k <= 1) || (Number.isSafeInteger(k) && k > 1))) {
    fail("E-TYPE", `sample() expects a fractional rate in (0, 1] or a positive integer row count > 1, got ${k}.`);
  }
  if (options === undefined) return Object.freeze({ k });
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail("E-TYPE", "sample() options must be an object ({ offset? }).");
  }
  const rec = options as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (key !== "offset") fail("E-TYPE", `sample() does not accept option ${JSON.stringify(key)}.`);
  }
  const rawOff = rec["offset"];
  if (rawOff === undefined) return Object.freeze({ k });
  if (typeof rawOff !== "number" || !Number.isFinite(rawOff) || rawOff < 0) {
    fail("E-TYPE", `sample({ offset }) must be a non-negative finite number, got ${show(rawOff)}.`);
  }
  const off = rawOff + 0;
  if (k <= 1 && off >= 1) {
    fail("E-TYPE", `sample() fractional offset must be in [0, 1), got ${off}.`);
  }
  if (k > 1 && off >= 1 && !Number.isSafeInteger(off)) {
    fail("E-TYPE", `sample() row-count offset must be in [0, 1) or a non-negative integer, got ${off}.`);
  }
  return off === 0 ? Object.freeze({ k }) : Object.freeze({ k, offset: off });
}

export interface InlineColSpec {
  readonly name: string;
  readonly rt: RType;
  readonly isHex?: boolean;
}

const PRECANONICALIZED_INLINE = /* @__PURE__ */ new WeakSet<object>();

/** Mark an array returned by `canonicalizeInlineRows()` as already validated and canonicalized (ADR 0265). */
export function markPrecanonicalizedInline(rows: readonly Canonical[]): void {
  PRECANONICALIZED_INLINE.add(rows);
}

function bytesToHexLowerInline(b: Uint8Array): string {
  let out = "";
  for (let i = 0; i < b.byteLength; i++) out += b[i]!.toString(16).padStart(2, "0");
  return out;
}

/**
 * Validate and canonicalize an array of row objects or positional row tuples for an `inline` plan node
 * into a frozen `Canonical` `Array(Tuple(...))` structure (L8, L11, S23, ADR 0265).
 */
export function canonicalizeInlineRows(
  value: unknown,
  cols: readonly InlineColSpec[],
  what = "inline()",
): Canonical {
  if (Array.isArray(value) && PRECANONICALIZED_INLINE.has(value)) {
    return value as Canonical;
  }
  if (!Array.isArray(value)) {
    return fail("E-TYPE", `${what} expects an array of row objects or tuples, got ${show(value)}.`);
  }
  if (cols.length === 0) {
    return fail("E-TYPE", `${what} requires at least one column.`);
  }
  const canonRows: Canonical[] = new Array(value.length);
  for (let idx = 0; idx < value.length; idx++) {
    const r = value[idx];
    const isRowArr = Array.isArray(r);
    let obj: Record<string, unknown> | undefined;
    if (isRowArr) {
      if (r.length !== cols.length) {
        fail("E-TYPE", `${what} row ${idx} has ${r.length} element(s), expected ${cols.length}.`);
      }
    } else if (r !== null && typeof r === "object") {
      const proto = Object.getPrototypeOf(r);
      if (proto !== Object.prototype && proto !== null) {
        fail("E-TYPE", `${what} row ${idx} must be a plain object or tuple array, got ${show(r)}.`);
      }
      obj = r as Record<string, unknown>;
    } else {
      fail("E-TYPE", `${what} row ${idx} must be a plain object or tuple array, got ${show(r)}.`);
    }
    const rowCells: Canonical[] = new Array(cols.length);
    for (let ci = 0; ci < cols.length; ci++) {
      const c = cols[ci]!;
      const rawVal = isRowArr ? (r as readonly unknown[])[ci] : (Object.hasOwn(obj!, c.name) ? obj![c.name] : undefined);
      const cellWhat = `${what} row ${idx} column ${JSON.stringify(c.name)}`;
      if (rawVal === null || rawVal === undefined) {
        if (!c.rt.nullable) {
          fail("E-TYPE", `${cellWhat} (${c.rt.text}) is not Nullable.`);
        }
        rowCells[ci] = null;
        continue;
      }
      if (c.isHex) {
        const bytes =
          rawVal instanceof Uint8Array
            ? rawVal
            : typeof rawVal === "string"
              ? (valUtf8Enc ??= new TextEncoder()).encode(rawVal)
              : fail("E-TYPE", `${cellWhat} (${c.rt.text}) expected string or Uint8Array.`);
        const fixed = /^FixedString\((\d+)\)$/.exec(c.rt.text);
        if (fixed && bytes.byteLength > Number(fixed[1])) {
          fail("E-TYPE", `${cellWhat} has ${bytes.byteLength} bytes, exceeding ${c.rt.text}.`);
        }
        rowCells[ci] = bytesToHexLowerInline(bytes);
      } else {
        const baseRt: RType = c.rt.nullable ? { ...c.rt, nullable: false } : c.rt;
        rowCells[ci] = canonical(rawVal, baseRt, cellWhat);
      }
    }
    canonRows[idx] = Object.freeze(rowCells);
  }
  return Object.freeze(canonRows);
}

