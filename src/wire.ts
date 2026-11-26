// From a compiled query to what a ClickHouse client sends. The first piece of
// the transport (spec §9.2): canonical text becomes the text the server parses.

import { notYet } from "./errors.ts";
import { typeOf } from "./load.ts";
import type { BoundParam, ParamInfo } from "./sql.ts";
import type { Canonical } from "./value.ts";

function one(type: string, value: Canonical): unknown {
  if (value === null) return null;
  const array = /^Array\((.*)\)$/.exec(type);
  if (typeof value !== "string") {
    const item = array ? array[1]! : type;
    // A client quotes a string inside a composite, and the server reads no quoted number. The canonical
    // text of a number holds nothing to escape, so a list of them is written out here.
    // A list of floats has no place for NULL, and the server reads one written there as 0 (verified on 26.8 and 26.11).
    if (/^Float/.test(item) && value.includes(null)) notYet(`NULL in a list bound as ${type}`);
    if (/^(U?Int|Float|Decimal|Bool)/.test(item)) return `[${value.map((v) => (v === null ? "NULL" : String(v))).join(",")}]`;
    return value.map((v) => one(item, v));
  }
  // An instant travels as epoch seconds: no session setting can reinterpret it, and the server
  // does not accept the ISO form with a zone designator.
  const precise = /^DateTime64\((\d)/.exec(type);
  if (precise) {
    const precision = Number(precise[1]);
    if (precision === 0) return value;
    const negative = value.startsWith("-");
    const digits = (negative ? value.slice(1) : value).padStart(precision + 1, "0");
    // The server reads "-0.500" as half a second after the epoch (verified on 26.11), so the one second
    // of instants that would be written that way has no numeric form. Refusing beats arriving as another instant.
    if (negative && digits.length === precision + 1 && digits[0] === "0") notYet(`A ${type} parameter in the last second before 1970 (${value} ticks)`, "Until then, compare with a whole second.");
    return `${negative ? "-" : ""}${digits.slice(0, -precision)}.${digits.slice(-precision)}`;
  }
  if (type === "Date" || type === "Date32") return new Date(Number(value) * 86_400_000).toISOString().slice(0, 10);
  return value;
}

/**
 * A value the type holds, for a parameter that is omitted: the server reads every substitution, and uses this one
 * for nothing (spec §10). It is the zero of the type where there is one and the wire carries it: an Enum has its
 * first label, and an instant is 100 000 seconds after the epoch, because the server does not read a DateTime
 * sent as a number below 10 000.
 */
function zero(type: string): Canonical {
  if (type.startsWith("Array(")) return [];
  const { kind, labels, precision = 0 } = typeOf(type);
  if (kind === "time") return `1${"0".repeat(5 + precision)}`;
  return kind === "enum" ? labels![0]! : kind === "bool" ? "false" : kind === "string" ? "" : kind === "uuid" ? "00000000-0000-0000-0000-000000000000" : kind === "ip" ? (type === "IPv4" ? "0.0.0.0" : "::") : "0";
}

/**
 * The parameters of a compiled query, by name, in the text form the server reads. An optional parameter the
 * query leaves unbound is omitted (S26): its presence flag is sent as 0, and with it a value of its type.
 * Whoever sets one sends its flag as 1 and its value.
 */
export function wireParams(query: { readonly params: readonly BoundParam[]; readonly unbound?: readonly ParamInfo[] }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of query.params) out[p.name] = one(p.type, p.value);
  for (const p of query.unbound ?? []) {
    if (p.required) continue;
    out[`_chdf_set_${p.name}`] = "0";
    out[p.name] = one(p.type, zero(p.type));
  }
  return out;
}
