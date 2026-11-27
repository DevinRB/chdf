// From a compiled query to what a ClickHouse client sends. The first piece of
// the transport (spec §9.2): canonical text becomes the text the server parses.

import { notYet } from "./errors.ts";
import { typeOf } from "./load.ts";
import type { BoundParam, ParamInfo } from "./sql.ts";
import type { Canonical } from "./value.ts";

const pad = (n: bigint, width: number): string => n.toString().padStart(width, "0");

/**
 * An instant as the text the server reads in a slot typed in UTC: `YYYY-MM-DD hh:mm:ss`, and the fraction at the
 * precision of the type. From ticks since the epoch, in integers, by the proleptic Gregorian calendar (the days-to-
 * civil-date arithmetic of Howard Hinnant), so no clock and no `Date` is asked (L10) and nothing is rounded (L5).
 *
 * Why text and not a number: the server refuses a `DateTime` sent as a number from 0 to 9 999, and a `DateTime64`
 * from 1 000 to 9 999, and reads `-0.500` as half a second after the epoch (decision 0032; experiments/E12). The
 * ISO form with a zone designator is refused too, so this is the server's own form, read in the zone the slot names.
 */
function instant(ticks: bigint, precision: number): string {
  const unit = 10n ** BigInt(precision);
  let seconds = ticks / unit;
  let fraction = ticks % unit;
  if (fraction < 0n) { fraction += unit; seconds -= 1n; }
  let days = seconds / 86_400n;
  let rest = seconds % 86_400n;
  if (rest < 0n) { rest += 86_400n; days -= 1n; }
  const z = days + 719_468n;
  const era = (z >= 0n ? z : z - 146_096n) / 146_097n;
  const doe = z - era * 146_097n;
  const yoe = (doe - doe / 1460n + doe / 36_524n - doe / 146_096n) / 365n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const day = doy - (153n * mp + 2n) / 5n + 1n;
  const month = mp < 10n ? mp + 3n : mp - 9n;
  const year = yoe + era * 400n + (month <= 2n ? 1n : 0n);
  const text = `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)} ${pad(rest / 3600n, 2)}:${pad((rest / 60n) % 60n, 2)}:${pad(rest % 60n, 2)}`;
  return precision ? `${text}.${pad(fraction, precision)}` : text;
}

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
  const precise = /^DateTime64\((\d)/.exec(type);
  if (precise) return instant(BigInt(value), Number(precise[1]));
  if (type.startsWith("DateTime")) return instant(BigInt(value), 0);
  if (type === "Date" || type === "Date32") return new Date(Number(value) * 86_400_000).toISOString().slice(0, 10);
  return value;
}

/**
 * A value the type holds, for a parameter that is omitted: the server reads every substitution, and uses this one
 * for nothing (spec §10). It is the zero of the type: 0, false, the empty string, the nil UUID, the zero addresses,
 * the empty list, the first day and the first instant of the epoch. An Enum has no zero and sends its first label,
 * which is the one with the lowest number.
 */
function zero(type: string): Canonical {
  if (type.startsWith("Array(")) return [];
  const { kind, labels } = typeOf(type);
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
