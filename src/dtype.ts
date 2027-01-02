// ClickHouse type-text parser and IP/UUID text formatters shared by core (RowBinary) and chdf/arrow.
// Kept in a leaf module with zero compiler imports so `chdf/arrow` stays lean.

import type { ChDtype, DateTimePrecision, DateValue, DecimalValue, GeoKind, InstantValue } from "../spec/contracts.ts";

/** All eight ClickHouse native geo types recognized as first-class `ChDtype` members (ADR 0258). */
export const GEO_KINDS: readonly GeoKind[] = /* @__PURE__ */ Object.freeze([
  "Point",
  "Ring",
  "LineString",
  "MultiPoint",
  "MultiLineString",
  "Polygon",
  "MultiPolygon",
  "Geometry",
] as const);

/**
 * ClickHouse `Geometry` Variant discriminator table (0..6; 255 = NULL in RowBinary).
 * Verified live against ClickHouse 26.8.51.4 and 26.12.3.7 (note: NOT alphabetical!).
 */
export const GEO_VARIANT_BRANCHES: readonly Exclude<GeoKind, "Geometry">[] = /* @__PURE__ */ Object.freeze([
  "LineString",
  "MultiLineString",
  "MultiPolygon",
  "Point",
  "Polygon",
  "Ring",
  "MultiPoint",
] as const);

const GEO_KIND_SET = /* @__PURE__ */ new Set<string>(GEO_KINDS);

/** True when `name` is one of the 8 ClickHouse native geo type names. */
export function isGeoKind(name: string): name is GeoKind {
  return GEO_KIND_SET.has(name);
}

const FLOAT64_DTYPE: ChDtype = /* @__PURE__ */ Object.freeze({ kind: "float", bits: 64 });
const POINT_WIRE_DTYPE: ChDtype = /* @__PURE__ */ Object.freeze({
  kind: "tuple",
  elements: /* @__PURE__ */ Object.freeze([/* @__PURE__ */ Object.freeze({ dtype: FLOAT64_DTYPE }), /* @__PURE__ */ Object.freeze({ dtype: FLOAT64_DTYPE })]),
});
const RING_WIRE_DTYPE: ChDtype = /* @__PURE__ */ Object.freeze({ kind: "array", item: POINT_WIRE_DTYPE });
const POLYGON_WIRE_DTYPE: ChDtype = /* @__PURE__ */ Object.freeze({ kind: "array", item: RING_WIRE_DTYPE });
const MULTIPOLYGON_WIRE_DTYPE: ChDtype = /* @__PURE__ */ Object.freeze({ kind: "array", item: POLYGON_WIRE_DTYPE });

/**
 * Underlying structural `ChDtype` wire layout for a concrete ClickHouse geo custom type
 * (`Point`..`MultiPolygon`), matching ClickHouse's `DataTypeCustomSimple` RowBinary & Arrow layout.
 */
export function geoWireDtype(geo: Exclude<GeoKind, "Geometry">): ChDtype {
  switch (geo) {
    case "Point": return POINT_WIRE_DTYPE;
    case "Ring":
    case "LineString":
    case "MultiPoint": return RING_WIRE_DTYPE;
    case "Polygon":
    case "MultiLineString": return POLYGON_WIRE_DTYPE;
    case "MultiPolygon": return MULTIPOLYGON_WIRE_DTYPE;
  }
}

/** Fast pure-JS RFC 3629 UTF-8 validator (L10). Returns false if any invalid byte sequence is present. */
export function isValidUtf8(bytes: Uint8Array): boolean {
  const len = bytes.byteLength;
  let i = 0;
  while (i < len) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) continue;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i >= len || (bytes[i++]! & 0xc0) !== 0x80) return false;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 1 >= len) return false;
      const b1 = bytes[i++]!, b2 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return false;
      if (b0 === 0xe0 && b1 < 0xa0) return false;
      if (b0 === 0xed && b1 >= 0xa0) return false;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 2 >= len) return false;
      const b1 = bytes[i++]!, b2 = bytes[i++]!, b3 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return false;
      if (b0 === 0xf0 && b1 < 0x90) return false;
      if (b0 === 0xf4 && b1 >= 0x90) return false;
    } else {
      return false;
    }
  }
  return true;
}

/** Split `a, b(c, d), e` at top-level commas, respecting single quotes and parentheses. */
export function splitTopLevel(args: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  for (let i = 0; i < args.length; i++) {
    const c = args[i]!;
    if (c === "\\") i++;
    else if (c === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      parts.push(args.slice(from, i).trim());
      from = i + 1;
    }
  }
  const tail = args.slice(from).trim();
  if (tail || parts.length) parts.push(tail);
  return parts;
}

const unquoteSqlString = (raw: string): string => {
  const inner = raw.slice(1, -1);
  return inner.replace(/\\(.)|''/g, (_, esc: string | undefined) => {
    if (esc === undefined) return "'";
    switch (esc) {
      case "n": return "\n";
      case "t": return "\t";
      case "r": return "\r";
      case "0": return "\0";
      case "b": return "\b";
      case "f": return "\f";
      default: return esc;
    }
  });
};

const hasBalancedParens = (args: string): boolean => {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < args.length; i++) {
    const c = args[i]!;
    if (c === "\\") i++;
    else if (c === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return !quoted && depth === 0;
};

const formatTupleMemberName = (name: string): string =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name.replace(/`/g, "``")}\``;

const quoteEnumLabel = (label: string): string => `'${label.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

const formatJsonSharedPath = (path: string): string =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(path) ? path : `\`${path.replace(/`/g, "``")}\``;

const parseJsonSharedFields = (args: string): readonly { readonly path: string; readonly dtype: ChDtype }[] => {
  const shared: { readonly path: string; readonly dtype: ChDtype }[] = [];
  let inShared = false;
  for (const rawPart of splitTopLevel(args)) {
    const part = rawPart.trim();
    if (!part) continue;
    const sharedPrefix = /^SHARED\s+(.+)$/s.exec(part);
    let specPart: string | undefined;
    if (sharedPrefix) {
      inShared = true;
      specPart = sharedPrefix[1]!.trim();
    } else if (inShared) {
      if (/^(?:SKIP\b|[a-z_][a-z0-9_]*\s*=)/i.test(part)) {
        inShared = false;
        continue;
      }
      specPart = part;
    }
    if (!specPart) continue;
    const fieldMatch = /^(`(?:``|[^`])*`|[A-Za-z_][A-Za-z0-9_.]*)\s+(.+)$/s.exec(specPart);
    if (!fieldMatch) return [];
    const rawName = fieldMatch[1]!;
    const path = rawName.startsWith("`") ? rawName.slice(1, -1).replace(/``/g, "`") : rawName;
    const dtype = parseDtype(fieldMatch[2]!);
    shared.push({ path, dtype });
  }
  return shared;
};

/** Format a `ChDtype` as canonical ClickHouse type text. */
export function formatDtype(d: ChDtype): string {
  switch (d.kind) {
    case "bool": return "Bool";
    case "int": return `${d.signed ? "Int" : "UInt"}${d.bits}`;
    case "float": return `Float${d.bits}`;
    case "decimal": return `Decimal(${d.precision}, ${d.scale})`;
    case "string": return d.fixed !== undefined ? `FixedString(${d.fixed})` : "String";
    case "date": return d.wide ? "Date32" : "Date";
    case "datetime": return d.timezone ? `DateTime('${d.timezone}')` : "DateTime";
    case "datetime64": return d.timezone ? `DateTime64(${d.precision}, '${d.timezone}')` : `DateTime64(${d.precision})`;
    case "enum": return `Enum${d.bits}(${d.members.map(([l, v]) => `${quoteEnumLabel(l)} = ${v}`).join(", ")})`;
    case "uuid": return "UUID";
    case "ipv4": return "IPv4";
    case "ipv6": return "IPv6";
    case "geo": return d.geo;
    case "nullable": return `Nullable(${formatDtype(d.inner)})`;
    case "lowCardinality": return `LowCardinality(${formatDtype(d.inner)})`;
    case "simpleAggregateFunction": return `SimpleAggregateFunction(${d.fn}, ${formatDtype(d.inner)})`;
    case "array": return `Array(${formatDtype(d.item)})`;
    case "map": return `Map(${formatDtype(d.key)}, ${formatDtype(d.value)})`;
    case "tuple":
      return `Tuple(${d.elements.map((el) => (el.name ? `${formatTupleMemberName(el.name)} ${formatDtype(el.dtype)}` : formatDtype(el.dtype))).join(", ")})`;
    case "json":
      if (d.text) return d.text;
      if (d.shared?.length) {
        return `JSON(SHARED ${d.shared.map((s) => `${formatJsonSharedPath(s.path)} ${formatDtype(s.dtype)}`).join(", ")})`;
      }
      return "JSON";
    case "opaque": return d.text;
  }
}

function dtypeToString(this: ChDtype): string {
  return formatDtype(this);
}

const withDtypeToString = (d: ChDtype): ChDtype => {
  Object.defineProperty(d, "toString", { value: dtypeToString, writable: true, configurable: true });
  return d;
};

/** Parse ClickHouse type text into `ChDtype` (with non-enumerable `toString()` returning canonical type text). */
export function parseDtype(text: string): ChDtype {
  return withDtypeToString(parseDtypeRaw(text));
}

function parseDtypeRaw(text: string): ChDtype {
  const trimmed = text.trim();
  const m = /^(\w+)(?:\((.*)\))?$/s.exec(trimmed);
  if (!m) return { kind: "opaque", text: trimmed };
  const head = m[1]!;
  const hasArgs = m[2] !== undefined;
  const args = m[2] ?? "";
  const im = /^(U?)Int(8|16|32|64|128|256)$/.exec(head);
  if (im) return { kind: "int", bits: Number(im[2]) as 8 | 16 | 32 | 64 | 128 | 256, signed: !im[1] };
  const dm = /^Decimal(32|64|128|256)$/.exec(head);
  if (dm) return { kind: "decimal", precision: ({ 32: 9, 64: 18, 128: 38, 256: 76 } as const)[dm[1] as "32" | "64" | "128" | "256"], scale: Number(args) };
  switch (head) {
    case "H3Index": return { kind: "int", bits: 64, signed: false };
    case "Bool": return { kind: "bool" };
    case "Float32": case "Float64": return { kind: "float", bits: head === "Float32" ? 32 : 64 };
    case "String": return { kind: "string" };
    case "FixedString": return { kind: "string", fixed: Number(args) };
    case "Date": case "Date32": return { kind: "date", wide: head === "Date32" };
    case "DateTime": { const tz = args.trim(); return tz ? { kind: "datetime", timezone: unquoteSqlString(tz) } : { kind: "datetime" }; }
    case "DateTime64": {
      const [p, tz] = splitTopLevel(args);
      const precision = Number(p) as DateTimePrecision;
      return tz ? { kind: "datetime64", precision, timezone: unquoteSqlString(tz) } : { kind: "datetime64", precision };
    }
    case "Decimal": { const [p, s] = splitTopLevel(args); return { kind: "decimal", precision: Number(p), scale: Number(s) }; }
    case "Enum8":
    case "Enum16": {
      const bits = head === "Enum8" ? 8 : 16;
      const members = splitTopLevel(args).map((part) => {
        const em = /^('(?:\\.|''|[^'\\])*')\s*=\s*(-?\d+)$/s.exec(part);
        return [em ? unquoteSqlString(em[1]!) : part, em ? Number(em[2]) : 0] as const;
      });
      return { kind: "enum", bits, members };
    }
    case "JSON": {
      if (!hasArgs) return { kind: "json" };
      if (!hasBalancedParens(args)) return { kind: "opaque", text: trimmed };
      const shared = parseJsonSharedFields(args);
      return shared.length > 0 ? { kind: "json", text: trimmed, shared } : { kind: "json", text: trimmed };
    }
    case "UUID": return { kind: "uuid" };
    case "IPv4": return { kind: "ipv4" };
    case "IPv6": return { kind: "ipv6" };
    case "Point":
    case "Ring":
    case "LineString":
    case "MultiPoint":
    case "MultiLineString":
    case "Polygon":
    case "MultiPolygon":
    case "Geometry":
      return hasArgs ? { kind: "opaque", text: trimmed } : { kind: "geo", geo: head };
    case "Nullable": return { kind: "nullable", inner: parseDtype(args) };
    case "LowCardinality": return { kind: "lowCardinality", inner: parseDtype(args) };
    case "SimpleAggregateFunction": {
      const [fn, inner] = splitTopLevel(args);
      if (fn && inner && /^[A-Za-z_][A-Za-z0-9_]*$/.test(fn)) {
        return { kind: "simpleAggregateFunction", fn, inner: parseDtype(inner) };
      }
      return { kind: "opaque", text: trimmed };
    }
    case "Array": return { kind: "array", item: parseDtype(args) };
    case "Map": {
      const [k, v] = splitTopLevel(args);
      return { kind: "map", key: parseDtype(k!), value: parseDtype(v!) };
    }
    case "Tuple": {
      const elements = splitTopLevel(args).map((part) => {
        const named = /^(`(?:``|[^`])*`|[A-Za-z_]\w*)\s+(.+)$/s.exec(part);
        if (named && !named[2]!.startsWith("(")) {
          const rawName = named[1]!;
          const cleanName = rawName.startsWith("`") ? rawName.slice(1, -1).replace(/``/g, "`") : rawName;
          return { name: cleanName, dtype: parseDtype(named[2]!) };
        }
        return { dtype: parseDtype(part) };
      });
      return { kind: "tuple", elements };
    }
    default:
      return { kind: "opaque", text: trimmed };
  }
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

/**
 * ClickHouse RowBinary UUID layout (verified on 26.11.6.4):
 * First 8 bytes are reversed (bytes 7..0), then second 8 bytes are reversed (bytes 15..8).
 */
export function formatUuidBytes(buf: Uint8Array, offset: number): string {
  const b = (i: number): string => HEX[buf[offset + i]!]!;
  return `${b(7)}${b(6)}${b(5)}${b(4)}-${b(3)}${b(2)}-${b(1)}${b(0)}-${b(15)}${b(14)}-${b(13)}${b(12)}${b(11)}${b(10)}${b(9)}${b(8)}`;
}

/** Standard RFC-4122 big-endian 16-byte UUID formatter (ArrowStream and local storage layout). */
export function formatUuidBigEndian(buf: Uint8Array, offset: number): string {
  const b = (i: number): string => HEX[buf[offset + i]!]!;
  return `${b(0)}${b(1)}${b(2)}${b(3)}-${b(4)}${b(5)}-${b(6)}${b(7)}-${b(8)}${b(9)}-${b(10)}${b(11)}${b(12)}${b(13)}${b(14)}${b(15)}`;
}

/** Parse a canonical 36-char UUID string into 16 big-endian bytes at `out[offset..]`. */
export function writeUuidBigEndian(uuid: string, out: Uint8Array, offset: number): void {
  let idx = 0;
  for (let i = 0; i < uuid.length && idx < 16; i++) {
    if (uuid.charCodeAt(i) === 45) continue; // '-'
    out[offset + idx++] = parseInt(uuid.slice(i, i + 2), 16);
    i++;
  }
}

/** Format a ClickHouse IPv4 UInt32 (little-endian on wire) as dotted quad. */
export function formatIpv4(v: number): string {
  return `${(v >>> 24) & 255}.${(v >>> 16) & 255}.${(v >>> 8) & 255}.${v & 255}`;
}

/** Strict dotted-quad IPv4 pattern (no leading zeros, octets 0..255). */
export const IPV4_RE: RegExp = /* @__PURE__ */ /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/** RFC 5952: lower case, no leading zeros, the first longest run of zero groups as `::`, and an IPv4-mapped tail dotted. */
export function canonicalIpv6(text: string): string | undefined {
  let source = text.toLowerCase();
  const dotted = /^(.*:)([\d.]+)$/.exec(source);
  if (dotted?.[2]?.includes(".")) {
    const quad = IPV4_RE.exec(dotted[2]);
    if (!quad) return undefined;
    source = `${dotted[1]}${((+quad[1]! << 8) | +quad[2]!).toString(16)}:${((+quad[3]! << 8) | +quad[4]!).toString(16)}`;
  }
  const halves = source.split("::");
  const part = (half: string | undefined): string[] => (half ? half.split(":") : []);
  const head = part(halves[0]);
  const tail = part(halves[1]);
  const missing = 8 - head.length - tail.length;
  if (halves.length > 2 || (halves.length === 2 ? missing < 1 : missing !== 0)) return undefined;
  const groups = [...head, ...new Array<string>(missing).fill("0"), ...tail];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return undefined;
  const n = groups.map((group) => parseInt(group, 16));
  let best = -1;
  let length = 1;
  for (let i = 0; i < 8; i++) {
    let j = i;
    while (n[j] === 0) j++;
    if (j - i > length) [best, length] = [i, j - i];
    if (j > i) i = j;
  }
  const out = n.map((group) => group.toString(16));
  if (best === 0 && length === 5 && n[5] === 0xffff) out.splice(6, 2, `${n[6]! >> 8}.${n[6]! & 255}.${n[7]! >> 8}.${n[7]! & 255}`);
  return best < 0 ? out.join(":") : `${out.slice(0, best).join(":")}::${out.slice(best + length).join(":")}`;
}

/** Parse dotted-quad IPv4 text into ClickHouse's unsigned 32-bit integer representation. */
export function parseIpv4(text: string): number {
  const p = text.split(".");
  return (((Number(p[0]) & 255) << 24) | ((Number(p[1]) & 255) << 16) | ((Number(p[2]) & 255) << 8) | (Number(p[3]) & 255)) >>> 0;
}

/** Parse an IPv6 string (canonical, expanded, compressed, or IPv4-mapped) into 16 big-endian bytes at `out[offset..]`. */
export function writeIpv6Bytes(raw: string, out: Uint8Array, offset: number): void {
  const [left, right] = raw.split("::");
  const expand = (s: string | undefined): number[] => {
    if (!s) return [];
    const groups: number[] = [];
    for (const part of s.split(":")) {
      if (part.includes(".")) {
        const q = part.split(".").map(Number);
        groups.push(((q[0]! & 255) << 8) | (q[1]! & 255), ((q[2]! & 255) << 8) | (q[3]! & 255));
      } else if (part) groups.push(parseInt(part, 16));
    }
    return groups;
  };
  const l = expand(left);
  const r = right !== undefined ? expand(right) : [];
  const pad = Math.max(0, 8 - l.length - r.length);
  let g = 0;
  for (const v of l) {
    if (g >= 8) break;
    out[offset + g * 2] = (v >>> 8) & 255;
    out[offset + g * 2 + 1] = v & 255;
    g++;
  }
  for (let k = 0; k < pad && g < 8; k++, g++) {
    out[offset + g * 2] = 0;
    out[offset + g * 2 + 1] = 0;
  }
  for (const v of r) {
    if (g >= 8) break;
    out[offset + g * 2] = (v >>> 8) & 255;
    out[offset + g * 2 + 1] = v & 255;
    g++;
  }
}

/** Format 16 big-endian bytes as canonical RFC 5952 IPv6 string matching ClickHouse `toString(IPv6)`. */
export function formatIpv6Bytes(buf: Uint8Array, offset: number): string {
  const groups = new Array<number>(8);
  for (let i = 0; i < 8; i++) {
    groups[i] = (buf[offset + i * 2]! << 8) | buf[offset + i * 2 + 1]!;
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) { bestStart = curStart; bestLen = curLen; }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) bestStart = -1;
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    return `::ffff:${(groups[6]! >> 8) & 255}.${groups[6]! & 255}.${(groups[7]! >> 8) & 255}.${groups[7]! & 255}`;
  }
  const parts: string[] = [];
  for (let i = 0; i < 8; i++) {
    if (i === bestStart) {
      parts.push("::");
      i += bestLen - 1;
      continue;
    }
    const needColon = parts.length > 0 && parts[parts.length - 1] !== "::";
    parts.push((needColon ? ":" : "") + groups[i]!.toString(16));
  }
  return parts.join("");
}

const pad = (n: bigint, width: number): string => {
  const neg = n < 0n;
  const s = (neg ? -n : n).toString().padStart(width, "0");
  return neg ? `-${s}` : s;
};

/**
 * Days since 1970-01-01 to civil `YYYY-MM-DD`, in pure integers (Howard Hinnant's
 * days-to-civil arithmetic), so no clock and no `Date` is asked (L10) and nothing rounds (L5).
 */
export function civilDate(days: bigint): { readonly year: bigint; readonly month: bigint; readonly day: bigint; readonly text: string } {
  const z = days + 719_468n;
  const era = (z >= 0n ? z : z - 146_096n) / 146_097n;
  const doe = z - era * 146_097n;
  const yoe = (doe - doe / 1460n + doe / 36_524n - doe / 146_096n) / 365n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const day = doy - (153n * mp + 2n) / 5n + 1n;
  const month = mp < 10n ? mp + 3n : mp - 9n;
  const year = yoe + era * 400n + (month <= 2n ? 1n : 0n);
  return { year, month, day, text: `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}` };
}

/** Inverse of `civilDate`: civil date back to days since 1970-01-01, for calendar round-trip validation (§9.2). */
export function daysFromCivil(year: bigint, month: bigint, day: bigint): bigint {
  const y = month <= 2n ? year - 1n : year;
  const era = (y >= 0n ? y : y - 399n) / 400n;
  const yoe = y - era * 400n;
  const doy = (153n * (month > 2n ? month - 3n : month + 9n) + 2n) / 5n + day - 1n;
  const doe = yoe * 365n + yoe / 4n - yoe / 100n + doy;
  return era * 146_097n + doe - 719_468n;
}

/** Format an instant as `YYYY-MM-DD hh:mm:ss(.frac)?` in UTC with calendar round-trip check (§9.2). */
export function instantWire(ticks: bigint, precision: number): string {
  const unit = 10n ** BigInt(precision);
  let seconds = ticks / unit;
  let fraction = ticks % unit;
  if (fraction < 0n) { fraction += unit; seconds -= 1n; }
  let days = seconds / 86_400n;
  let rest = seconds % 86_400n;
  if (rest < 0n) { rest += 86_400n; days -= 1n; }
  const d = civilDate(days);
  if (daysFromCivil(d.year, d.month, d.day) !== days) throw new RangeError(`Bound instant ${ticks} failed calendar round-trip.`);
  const text = `${d.text} ${pad(rest / 3600n, 2)}:${pad((rest / 60n) % 60n, 2)}:${pad(rest % 60n, 2)}`;
  return precision ? `${text}.${pad(fraction, precision)}` : text;
}

/** Format an instant as strict ISO 8601 UTC (`YYYY-MM-DDTHH:MM:SS(.frac)?Z`), pure integers (L5, L10). */
export function instantISO(ticks: bigint, precision: number): string {
  return `${instantWire(ticks, precision).replace(" ", "T")}Z`;
}

/** Format an exact unscaled decimal integer at `scale` digits without passing through a float (L5). */
export function formatDecimal(unscaled: bigint, scale: number): string {
  if (scale <= 0) return unscaled.toString();
  const neg = unscaled < 0n;
  const digits = (neg ? -unscaled : unscaled).toString().padStart(scale + 1, "0");
  const split = digits.length - scale;
  return `${neg ? "-" : ""}${digits.slice(0, split)}.${digits.slice(split)}`;
}

/** True for `DecimalValue` objects returned by `Table` (and matching structural objects). */
export function isDecimalValue(v: unknown): v is DecimalValue {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const d = v as { readonly unscaled?: unknown; readonly scale?: unknown; readonly toFixed?: unknown };
  return (
    typeof d.unscaled === "bigint" &&
    typeof d.scale === "number" &&
    Number.isInteger(d.scale) &&
    d.scale >= 0 &&
    d.scale <= 76 &&
    typeof d.toFixed === "function"
  );
}

/** True for `DateValue` objects returned by `Table` (and matching structural objects). */
export function isDateValue(v: unknown): v is DateValue {
  if (v === null || typeof v !== "object" || Array.isArray(v) || v instanceof Date) return false;
  const d = v as { readonly days?: unknown; readonly toISOString?: unknown };
  return (
    typeof d.days === "number" &&
    Number.isSafeInteger(d.days) &&
    typeof d.toISOString === "function" &&
    !("ticks" in v)
  );
}

/** True for `InstantValue` objects returned by `Table` (and matching structural objects). */
export function isInstantValue(v: unknown): v is InstantValue {
  if (v === null || typeof v !== "object" || Array.isArray(v) || v instanceof Date) return false;
  const d = v as { readonly ticks?: unknown; readonly precision?: unknown; readonly toISOString?: unknown };
  return (
    typeof d.ticks === "bigint" &&
    typeof d.precision === "number" &&
    Number.isInteger(d.precision) &&
    d.precision >= 0 &&
    d.precision <= 9 &&
    typeof d.toISOString === "function"
  );
}

/** Losslessly rescale instant ticks from `fromPrecision` to `toPrecision`, returning `undefined` if precision would be lost (S15). */
export function scaleInstantTicksExact(ticks: bigint, fromPrecision: number, toPrecision: number): bigint | undefined {
  if (fromPrecision === toPrecision) return ticks;
  if (fromPrecision < toPrecision) return ticks * 10n ** BigInt(toPrecision - fromPrecision);
  const divisor = 10n ** BigInt(fromPrecision - toPrecision);
  if (ticks % divisor !== 0n) return undefined;
  return ticks / divisor;
}
