// From a compiled query to what a ClickHouse client sends. The first piece of
// the transport (spec §9.2): canonical text becomes the text the server parses.

import { notYet } from "./errors.ts";
import type { BoundParam } from "./sql.ts";
import type { Canonical } from "./value.ts";

/** The bytes of a float as the server holds them, in hex: what `reinterpret(unhex(...))` reads back (decisions/0014). */
function bytes(text: string, width: number): string {
  const view = new DataView(new ArrayBuffer(8));
  if (width === 4) view.setFloat32(0, Number(text), true);
  else view.setFloat64(0, Number(text), true);
  let out = "";
  for (let i = 0; i < width; i++) out += view.getUint8(i).toString(16).padStart(2, "0");
  return out;
}

function one(type: string, value: Canonical): unknown {
  if (value === null) return null;
  // No float goes as text: the baseline server reads three in ten of them one unit in the last place off.
  const float = /^(?:Array\()?Float(32|64)\)?$/.exec(type);
  if (float) {
    return (typeof value === "string" ? [value] : value)
      .map((v) => (typeof v === "string" ? bytes(v, float[1] === "32" ? 4 : 8) : notYet(`NULL in a list bound as ${type}`)))
      .join("");
  }
  const array = /^Array\((.*)\)$/.exec(type);
  if (typeof value !== "string") {
    const item = array ? array[1]! : type;
    // A client quotes a string inside a composite, and the server reads no quoted number. The canonical
    // text of a number holds nothing to escape, so a list of them is written out here.
    if (/^(U?Int|Decimal|Bool)/.test(item)) return `[${value.map((v) => (v === null ? "NULL" : String(v))).join(",")}]`;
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

/** The parameters of a compiled query, by name, in the text form the server reads. */
export function wireParams(query: { readonly params: readonly BoundParam[] }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of query.params) out[p.name] = one(p.type, p.value);
  return out;
}
