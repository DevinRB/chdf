// From a compiled query to what a ClickHouse client sends. The first piece of
// the transport (spec §9.2): canonical text becomes the text the server parses.

import type { BoundParam } from "./sql.ts";
import type { Canonical } from "./value.ts";

function one(type: string, value: Canonical): unknown {
  if (value === null) return null;
  const array = /^Array\((.*)\)$/.exec(type);
  if (typeof value !== "string") return value.map((item) => one(array ? array[1]! : type, item));
  // An instant travels as epoch seconds: no session setting can reinterpret it, and the server
  // does not accept the ISO form with a zone designator.
  const precise = /^DateTime64\((\d)/.exec(type);
  if (precise) {
    const precision = Number(precise[1]);
    if (precision === 0) return value;
    const negative = value.startsWith("-");
    const digits = (negative ? value.slice(1) : value).padStart(precision + 1, "0");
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
