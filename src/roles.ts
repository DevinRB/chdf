// Roles: what the columns of a frame mean, from the roles of a table through every node of a plan (spec §8, §8.1;
// L12; decisions/0047). A role names columns and lives while they do. A node that cannot keep a role drops it, and
// the frame says so: which role, of which column, at which node of its chain, and why.
//
// Pure. A frame carries what `step` makes of its node, and pass 1 comes to the same by giving a plan to the verbs
// again (bind.ts), so a plan that arrived as data has the roles the chain that wrote it had.

import type { Dimension, FrameRoles, IdentifierRole, Measure, RoleDrop, Roles, TableRoles } from "../spec/contracts.ts";
import { fail } from "./errors.ts";
import type { Node } from "./expr.ts";
import { canonicalText, type Named, type PlanNode } from "./plan.ts";
import type { RType } from "./types.ts";

type Key = keyof Roles;
type Out = { -readonly [K in Key]?: Roles[K] };
type Listed = "measures" | "dimensions" | "identifiers";
/** What was dropped, newest first: a chain, so that a verb adds to it without copying it. */
interface Drops {
  readonly before: Drops | null;
  readonly here: readonly RoleDrop[];
}

/** What a frame knows of its roles. */
export interface Facts {
  /** The roles in force, as the contracts hold them. `false` and a dimension that is not enabled are not in force. */
  readonly roles: Roles;
  /** What rests on inference alone: a role by its key, and a measure or a dimension by its key, a NUL and its column. */
  readonly inferred: ReadonlySet<string>;
  /** A filter beneath holds the `knownAt` column to an instant, so picking the latest row folds no revision after it (§8.1). */
  readonly bounded: boolean;
  /** A pick of the latest row folded the revisions of each key with nothing to hold them to an instant. It is the frame that is folded: a `knownAt` it has, or is given later, is `collapsed`. */
  readonly folded: boolean;
  /** A filter beneath holds the `recordedAt` column to an instant, so picking the latest row folds no revision after it (§8.1). */
  readonly boundedRecorded: boolean;
  /** A pick of the latest row folded revisions along `recordedAt` without an upper bound on it (§8.1). */
  readonly foldedRecorded: boolean;
  /** Columns pinned to a single constant value by an upstream filter (`eq` to literal or required param under `and`). */
  readonly pinned: ReadonlySet<string>;
  /** Columns upper-bounded by a static filter (`<=`, `<`, `=` against a constant/param under `and`), surviving renames/projections. */
  readonly boundedCols: ReadonlySet<string>;
  readonly dropped: Drops | null;
  /** Where this frame's node is on its chain, the scan being 0, as in the source map. */
  readonly verb: number;
}

const NO_ROLES: Roles = Object.freeze({});
/** A frame with no roles: one over `tableRef`, which has no catalog to say any. */
export const NONE: Facts = Object.freeze({ roles: NO_ROLES, inferred: new Set<string>(), bounded: false, folded: false, boundedRecorded: false, foldedRecorded: false, pinned: new Set<string>(), boundedCols: new Set<string>(), dropped: null, verb: 0 });

/** The order a frame's roles are written in: the contracts'. */
const ORDER: readonly Key[] = ["entityKeys", "eventTime", "tieBreakSeq", "validInterval", "knownAt", "recordedAt", "assumedLag", "measures", "dimensions", "identifiers", "lateness", "appendOnly", "uniqueOrder", "uniqueKeys", "concordance"];
/** The roles that are about the event time: each goes when it goes. */
const TIMED: readonly Key[] = ["tieBreakSeq", "assumedLag", "lateness", "uniqueOrder"];
/**
 * The roles that say rows can be told apart: by entity keys + event time (+ tie-break) or by entity keys alone
 * (§8.4, decision 0108). They go when entityKeys change or drop, and where a row can be duplicated.
 */
const IDENTIFY: readonly Key[] = ["tieBreakSeq", "uniqueOrder", "uniqueKeys"];
/** The two that say how rows arrive: that the rows of an event time stop arriving, and that a row that is there stays as it is. */
const ARRIVING = ["lateness", "appendOnly"] as const;
/** Numeric target type text (including Nullable/LowCardinality wrappers), used to recognize numeric casts. */
const NUMERIC_CAST = /^(?:Nullable\(|LowCardinality\()*(?:Float(?:32|64)|U?Int(?:8|16|32|64|128|256)|Decimal(?:32|64|128|256)?\([^)]+\))\)*$/;
/** Temporal target type text (including Nullable/LowCardinality wrappers), used to recognize safe temporal precision/nullability casts. */
export const TEMPORAL_CAST = /^(?:Nullable\(|LowCardinality\()*(?:Date(?:32)?|DateTime(?:64)?(?:\([^)]*\))?)\)*$/;

export function unwrapTypeWrapper(text: string): string {
  let s = text.trim();
  for (;;) {
    if (s.startsWith("Nullable(") && s.endsWith(")")) s = s.slice(9, -1).trim();
    else if (s.startsWith("LowCardinality(") && s.endsWith(")")) s = s.slice(15, -1).trim();
    else break;
  }
  return s;
}

/** Parse a temporal ClickHouse type string into an RType, or undefined for non-temporal types. */
export function parseTemporalRt(raw: string): RType | undefined {
  let s = raw.trim();
  if (!TEMPORAL_CAST.test(s)) return undefined;
  let nullable = false;
  for (;;) {
    if (s.startsWith("Nullable(") && s.endsWith(")")) {
      nullable = true;
      s = s.slice(9, -1).trim();
    } else if (s.startsWith("LowCardinality(") && s.endsWith(")")) {
      s = s.slice(15, -1).trim();
    } else break;
  }
  if (s === "Date" || s === "Date32") return { kind: "date", text: s, nullable };
  if (s === "DateTime" || s.startsWith("DateTime(")) return { kind: "time", text: s, precision: 0, nullable };
  const m = /^DateTime64\((\d+)/.exec(s);
  if (m) return { kind: "time", text: s, precision: Number(m[1]), nullable };
  return undefined;
}

/**
 * True only when every cast in `castsOuterToInner` preserves temporal resolution, range, and nullability
 * without lossy truncation (e.g. rejects DateTime64->Date32/Date/DateTime, Date32->Date, Nullable->non-Nullable, and unknown `any` sources).
 */
export function safeTemporalCastChain(fromRt: RType | undefined, castsOuterToInner: readonly string[]): boolean {
  if (!fromRt) return false;
  let kind = fromRt.kind;
  let text = unwrapTypeWrapper(fromRt.text);
  let precision = fromRt.precision ?? 0;
  let isNullable = fromRt.nullable;
  for (let i = castsOuterToInner.length - 1; i >= 0; i--) {
    const rawTo = castsOuterToInner[i]!;
    if (kind === "any") return false;
    const toNullable = /(?:^|\()Nullable\(/.test(rawTo);
    if (isNullable && !toNullable) return false;
    const to = unwrapTypeWrapper(rawTo);
    if (to === "Date") {
      if (kind !== "date" || text !== "Date") return false;
    } else if (to === "Date32") {
      if (kind !== "date") return false;
      text = "Date32";
    } else if (to === "DateTime" || to.startsWith("DateTime(")) {
      if (kind !== "time" || text.startsWith("DateTime64")) return false;
      text = to;
      precision = 0;
    } else if (to.startsWith("DateTime64(")) {
      const m = /^DateTime64\((\d+)/.exec(to);
      if (!m || kind !== "time") return false;
      const toPrec = Number(m[1]);
      if (toPrec < precision) return false;
      text = to;
      precision = toPrec;
    } else {
      return false;
    }
    isNullable = isNullable || toNullable;
  }
  return true;
}

export type AllowTemporalCast = (fromCol: string, castsOuterToInner: readonly string[]) => boolean;

/** Clock and temporal-order roles preserved across lossless temporal `cast()` conversions (decision 0226). */
const CLOCK_ROLES: ReadonlySet<Key> = new Set(["eventTime", "knownAt", "recordedAt", "tieBreakSeq", "validInterval"]);

export function makeAllowTemporalCast(inputCols?: readonly { readonly name: string; readonly rt: RType }[]): AllowTemporalCast | undefined {
  return inputCols
    ? (fromCol, casts) => {
        const c = inputCols.find((x) => x.name === fromCol);
        return c !== undefined && safeTemporalCastChain(c.rt, casts);
      }
    : undefined;
}

/** Unwrap `NAN_TO_NULL` and optionally `cast` nodes (`"numeric"`, `"temporal"`, or `"any"`). */
function unwrapNode(value: Node | undefined, casts: "none" | "numeric" | "temporal" | "any" = "none"): Node | undefined {
  let cur = value;
  while (cur) {
    if (cur.kind === "unary" && cur.op === "NAN_TO_NULL") cur = cur.arg;
    else if (
      cur.kind === "cast" &&
      (casts === "any" || (casts === "numeric" && NUMERIC_CAST.test(cur.to)) || (casts === "temporal" && TEMPORAL_CAST.test(cur.to)))
    ) {
      cur = cur.arg;
    } else break;
  }
  return cur;
}

/** The column a value is: a column, or a column with NaN made NULL (and optionally casts) (§8.1). */
function columnOf(value: Node | undefined, casts: "none" | "numeric" | "temporal" | "any" = "none"): string | undefined {
  const inner = unwrapNode(value, casts);
  return inner?.kind === "col" ? inner.name : undefined;
}

function peelColTemporal(value: Node, allowCast?: AllowTemporalCast): Node {
  let cur = value;
  const casts: string[] = [];
  while (cur) {
    if (cur.kind === "unary" && cur.op === "NAN_TO_NULL") cur = cur.arg;
    else if (cur.kind === "cast" && TEMPORAL_CAST.test(cur.to)) {
      casts.push(cur.to);
      cur = cur.arg;
    } else break;
  }
  if (cur.kind === "col" && (casts.length === 0 || (allowCast !== undefined && allowCast(cur.name, casts)))) return cur;
  return value;
}

export function temporalColOf(value: Node | undefined, allowCast?: AllowTemporalCast): string | undefined {
  if (!value) return undefined;
  const peeled = peelColTemporal(value, allowCast);
  return peeled.kind === "col" ? peeled.name : undefined;
}

/** Unwrap safe temporal precision/nullability casts on columns inside filter bounds predicates. */
export function peelTemporal(node: Node, allowCast?: AllowTemporalCast): Node {
  if (node.kind === "bin") {
    if (node.op === "AND") {
      const lhs = peelTemporal(node.lhs, allowCast);
      const rhs = peelTemporal(node.rhs, allowCast);
      return lhs === node.lhs && rhs === node.rhs ? node : { ...node, lhs, rhs };
    }
    if (/^(EQ|LT|LTE|GT|GTE)$/.test(node.op)) {
      const lhs = peelColTemporal(node.lhs, allowCast);
      const rhs = peelColTemporal(node.rhs, allowCast);
      return lhs === node.lhs && rhs === node.rhs ? node : { ...node, lhs, rhs };
    }
  } else if (node.kind === "in" || node.kind === "inSubquery") {
    const arg = peelColTemporal(node.arg, allowCast);
    return arg === node.arg ? node : { ...node, arg };
  }
  return node;
}

function collectComparedCols(node: Node, into: Set<string>): void {
  if (node.kind === "bin") {
    if (node.op === "AND") {
      collectComparedCols(node.lhs, into);
      collectComparedCols(node.rhs, into);
    } else if (/^(EQ|LT|LTE|GT|GTE)$/.test(node.op)) {
      if (node.lhs.kind === "col") into.add(node.lhs.name);
      if (node.rhs.kind === "col") into.add(node.rhs.name);
    }
  } else if (node.kind === "in" && node.arg.kind === "col") {
    into.add(node.arg.name);
  }
}

function collectBounded(predicate: Node, into: Set<string>, allowCast?: AllowTemporalCast): void {
  const peeled = peelTemporal(predicate, allowCast);
  const cols = new Set<string>();
  collectComparedCols(peeled, cols);
  for (const col of cols) {
    if (bounds(peeled, col)) into.add(col);
  }
}
const quote = (name: string): string => JSON.stringify(name);
const mark = (key: Listed, column: string): string => `${key}\0${column}`;
const lost = (role: Key, verb: number, reason: string, column?: string): RoleDrop => Object.freeze(column === undefined ? { role, verb, reason } : { role, column, verb, reason });

/** A list of a frame's roles, from the map it was worked out in. */
const listOf = <T>(list: ReadonlyMap<string, T>): readonly (readonly [string, T])[] => Object.freeze([...list].map((pair) => Object.freeze(pair)));

/** Companion and qualifier columns declared on a measure (`currencyColumn`, `unitColumn`, `qualifiedBy`). */
export const companionCols = (m: Measure): readonly string[] =>
  m.kind === "none"
    ? []
    : [
        ...(m.currencyColumn !== undefined ? [m.currencyColumn] : []),
        ...(m.unitColumn !== undefined ? [m.unitColumn] : []),
        ...(m.qualifiedBy ?? []),
      ];

/** The columns a measure names beside its own. */
const beside = (m: Measure): readonly string[] => [
  ...(m.kind === "ratio" ? [m.numerator, m.denominator] : m.kind === "snapshot" ? m.entityKey : []),
  ...companionCols(m),
];

const moved = (m: Measure, to: readonly string[]): Measure => {
  if (m.kind === "none") return m;
  let i = 0;
  const extra: Record<string, unknown> = {};
  if (m.kind === "ratio") {
    extra["numerator"] = to[i++]!;
    extra["denominator"] = to[i++]!;
  } else if (m.kind === "snapshot") {
    extra["entityKey"] = Object.freeze(to.slice(i, i + m.entityKey.length));
    i += m.entityKey.length;
  }
  if (m.currencyColumn !== undefined) extra["currencyColumn"] = to[i++]!;
  if (m.unitColumn !== undefined) extra["unitColumn"] = to[i++]!;
  if (m.qualifiedBy !== undefined) {
    extra["qualifiedBy"] = Object.freeze(to.slice(i, i + m.qualifiedBy.length));
    i += m.qualifiedBy.length;
  }
  return Object.keys(extra).length ? (Object.freeze({ ...m, ...extra }) as Measure) : m;
};

/** Remap a measure's entity/companion columns into `kept` keys after aggregation, omitting pinned columns absent from output. */
function carriedMeasure(m: Measure, kept: ReadonlyMap<string, string>): Measure {
  if (m.kind === "none") return m;
  const extra: Record<string, unknown> = {};
  let changed = false;
  if (m.kind === "snapshot") {
    extra["entityKey"] = Object.freeze(m.entityKey.map((k) => kept.get(k)!));
    changed = true;
  }
  if (m.currencyColumn !== undefined) {
    changed = true;
    extra["currencyColumn"] = kept.get(m.currencyColumn);
  }
  if (m.unitColumn !== undefined) {
    changed = true;
    extra["unitColumn"] = kept.get(m.unitColumn);
  }
  if (m.qualifiedBy !== undefined) {
    changed = true;
    const next = m.qualifiedBy.map((c) => kept.get(c)).filter((c): c is string => c !== undefined);
    extra["qualifiedBy"] = next.length ? Object.freeze(next) : undefined;
  }
  if (!changed) return m;
  const out: Record<string, unknown> = { ...m, ...extra };
  for (const k of ["currencyColumn", "unitColumn", "qualifiedBy"] as const) if (out[k] === undefined) delete out[k];
  return Object.freeze(out) as Measure;
}

/** The columns a `validInterval` names: two for `[start, end]`, or one for a resample bucket interval. */
const intervalCols = (v: Roles["validInterval"]): readonly string[] => (v === undefined ? [] : "column" in v ? [v.column] : v);

/** Every column the roles name, for whoever holds them to a schema. */
export function named(roles: Roles): string[] {
  const names = [...(roles.entityKeys ?? []), ...intervalCols(roles.validInterval)];
  for (const one of [roles.eventTime, roles.tieBreakSeq, roles.knownAt?.column, roles.recordedAt?.column]) if (one !== undefined) names.push(one);
  for (const [column, measure] of roles.measures ?? []) names.push(column, ...beside(measure));
  for (const [column] of roles.dimensions ?? []) names.push(column);
  for (const [column] of roles.identifiers ?? []) names.push(column);
  return names;
}

/** Why roles do not hold together, or nothing: a role about eventTime without eventTime, or uniqueKeys without entityKeys. */
export function incoherent(roles: Roles): string | undefined {
  const about = roles.eventTime === undefined ? TIMED.find((key) => roles[key] !== undefined) : undefined;
  if (about) return `${about} requires eventTime, but no eventTime role is declared`;
  if (roles.uniqueKeys !== undefined && !roles.entityKeys?.length) return "uniqueKeys requires entityKeys, but no entityKeys role is declared";
  return undefined;
}

/** The roles in force, in their one order, `knownAt`/`recordedAt` marked as folded or not, and the one empty value where there are none. */
function settle(out: Out, folded: boolean, foldedRecorded: boolean): Roles {
  const roles: Record<string, unknown> = {};
  for (const key of ORDER) {
    const value = out[key];
    if (value === undefined || value === false || ((key === "measures" || key === "dimensions" || key === "identifiers") && !(value as readonly unknown[]).length)) continue;
    const isClock = key === "knownAt" || key === "recordedAt";
    const clock = isClock ? (value as NonNullable<Roles["knownAt"]>) : undefined;
    const isFolded = key === "recordedAt" ? foldedRecorded : folded;
    roles[key] = !clock || !!clock.collapsed === isFolded
      ? value
      : Object.freeze({ column: clock.column, ...(clock.offset ? { offset: clock.offset } : {}), ...(isFolded ? { collapsed: true as const } : {}) });
  }
  return Object.keys(roles).length ? (Object.freeze(roles) as Roles) : NO_ROLES;
}

const after = (
  from: Facts,
  verb: number,
  out: Out,
  inferred: ReadonlySet<string>,
  drops: readonly RoleDrop[],
  bounded = from.bounded,
  folded = from.folded,
  pinned: ReadonlySet<string> = from.pinned,
  boundedRecorded = from.boundedRecorded,
  foldedRecorded = from.foldedRecorded,
  boundedCols: ReadonlySet<string> = from.boundedCols,
): Facts => {
  const roles = settle(out, folded, foldedRecorded);
  return {
    roles,
    inferred,
    bounded: bounded && roles.knownAt !== undefined && roles.knownAt.offset === undefined,
    folded,
    boundedRecorded: boundedRecorded && roles.recordedAt !== undefined && roles.recordedAt.offset === undefined,
    foldedRecorded,
    pinned,
    boundedCols,
    dropped: drops.length ? { before: from.dropped, here: drops } : from.dropped,
    verb,
  };
};

/**
 * `roles` declared over what `base` has: each role they name replaces the earlier one, a measure or a dimension
 * column by column, and is annotated (§8.1). A role about the event time that is not said again goes when the event
 * time becomes another column, and what says rows can be told apart when the entity keys change: each was a claim
 * about the earlier one. A declaration can say that a frame is folded, and cannot say that a folded one is not.
 */
function declare(base: Facts, roles: Roles, verb: number): Facts {
  const before = base.roles;
  const out: Out = { ...before };
  const inferred = new Set(base.inferred);
  const drops: RoleDrop[] = [];
  for (const key of ORDER) {
    const value = roles[key];
    if (value === undefined) continue;
    if (key === "measures" || key === "dimensions" || key === "identifiers") {
      const list = new Map<string, Measure | Dimension | IdentifierRole>(before[key] ?? []);
      for (const [column, one] of value as readonly (readonly [string, Measure | Dimension | IdentifierRole])[]) {
        inferred.delete(mark(key, column));
        if (
          (key === "dimensions" && (one as Dimension).enabled === false) ||
          (key === "identifiers" && !("scheme" in (one as IdentifierRole))) ||
          (key === "measures" && (one as Measure).kind === "none")
        ) list.delete(column);
        else list.set(column, one);
      }
      (out as Record<string, unknown>)[key] = listOf(list);
    } else {
      (out as Record<string, unknown>)[key] = value;
      inferred.delete(key);
    }
  }
  if (roles.concordance !== undefined) {
    if (roles.concordance) out.concordance = true;
    else delete out.concordance;
  }
  const again = (key: Key, what: string): void => {
    if (roles[key] !== undefined || out[key] === undefined) return;
    drops.push(lost(key, verb, `Declared for the previous ${what}, which was replaced.`, key === "tieBreakSeq" ? out.tieBreakSeq : undefined));
    delete out[key];
  };
  if (roles.eventTime !== undefined && before.eventTime !== undefined && roles.eventTime !== before.eventTime) for (const key of TIMED) again(key, "eventTime");
  if (roles.entityKeys && before.entityKeys && canonicalText(roles.entityKeys) !== canonicalText(before.entityKeys)) for (const key of IDENTIFY) again(key, "entityKeys");
  return after(
    base,
    verb,
    out,
    inferred,
    drops,
    (base.bounded && out.knownAt?.column === before.knownAt?.column && !out.knownAt?.offset) ||
      (out.knownAt !== undefined && !out.knownAt.offset && base.boundedCols.has(out.knownAt.column)),
    base.folded || roles.knownAt?.collapsed === true,
    base.pinned,
    (base.boundedRecorded && out.recordedAt?.column === before.recordedAt?.column && !out.recordedAt?.offset) ||
      (out.recordedAt !== undefined && !out.recordedAt.offset && base.boundedCols.has(out.recordedAt.column)),
    base.foldedRecorded || roles.recordedAt?.collapsed === true,
    base.boundedCols,
  );
}

/** The roles of a table of a catalog: the annotated ones over the inferred ones, and each overlay over those, in turn (§8, §8.5). */
export function scanned(table: TableRoles, overlays: readonly Roles[] = []): Facts {
  const inferred = declare(NONE, table.inferred, 0);
  const all = new Set<string>();
  for (const key of ORDER) {
    if (key === "measures" || key === "dimensions" || key === "identifiers") for (const [column] of inferred.roles[key] ?? []) all.add(mark(key, column));
    else if (inferred.roles[key] !== undefined) all.add(key);
  }
  return Object.freeze([table.annotated, ...overlays].reduce<Facts>((facts, roles) => declare(facts, roles, 0), { ...inferred, inferred: all }));
}

/** Role propagation for a `FINAL` scan (spec §8.1, decision 0136): drops `appendOnly` and `lateness` and marks `knownAt`/`recordedAt` collapsed. */
export function finalized(from: Facts): Facts {
  if (from.roles === NO_ROLES && from.pinned.size === 0 && from.boundedCols.size === 0) return { ...from, folded: true, foldedRecorded: true };
  const out: Out = { ...from.roles };
  const drops = ARRIVING.filter((key) => out[key]).map((key) => lost(key, 0, "FINAL collapses replacement/mutated rows at read time."));
  for (const key of ARRIVING) delete out[key];
  return after(from, 0, out, from.inferred, drops, from.bounded, true, from.pinned, from.boundedRecorded, true, from.boundedCols);
}

/**
 * The roles of `from` in a result where its column `c` is named `to(c, role)`, or is not there. A role is kept where
 * every column it names remains, and dropped where one does not, with that column and with `why` it went. What is
 * about the event time goes with it, and what says rows can be told apart with the entity keys too. `skip` lists roles
 * the caller settles.
 */
function carry(from: Facts, verb: number, to: (column: string, role: Key) => string | undefined, why: (column: string, role: Key) => string, skip: readonly Key[] = []): { out: Out; inferred: Set<string>; drops: RoleDrop[] } {
  const { roles } = from;
  const out: Out = {};
  const inferred = new Set<string>();
  const drops: RoleDrop[] = [];
  /** `names` as the result has them, or nothing once the first that is not there has been reported, against `subject`. */
  const names = (role: Key, columns: readonly string[], subject?: string): string[] | undefined => {
    const made: string[] = [];
    for (const column of columns) {
      const next = to(column, role);
      if (next === undefined) return void drops.push(lost(role, verb, why(column, role), subject ?? column));
      made.push(next);
    }
    return made;
  };
  const one = <K extends Key>(role: K, columns: readonly string[] | undefined, value: (made: string[]) => Roles[K]): void => {
    const made = columns && !skip.includes(role) ? names(role, columns) : undefined;
    if (!made) return;
    out[role] = value(made);
    if (from.inferred.has(role)) inferred.add(role);
  };
  one("entityKeys", roles.entityKeys, (made) => Object.freeze(made));
  one("eventTime", roles.eventTime === undefined ? undefined : [roles.eventTime], ([made]) => made);
  one("tieBreakSeq", roles.tieBreakSeq === undefined ? undefined : [roles.tieBreakSeq], ([made]) => made);
  one(
    "validInterval",
    roles.validInterval ? intervalCols(roles.validInterval) : undefined,
    (made) => (Array.isArray(roles.validInterval) ? Object.freeze([made[0]!, made[1]!] as const) : Object.freeze({ ...(roles.validInterval as Exclude<NonNullable<Roles["validInterval"]>, readonly [string, string]>), column: made[0]! })),
  );
  one("knownAt", roles.knownAt && [roles.knownAt.column], ([made]) => Object.freeze({ ...roles.knownAt!, column: made! }));
  one("recordedAt", roles.recordedAt && [roles.recordedAt.column], ([made]) => Object.freeze({ ...roles.recordedAt!, column: made! }));
  for (const key of ["assumedLag", "lateness", "appendOnly", "uniqueOrder", "uniqueKeys"] as const) if (roles[key] !== undefined && !skip.includes(key)) (out as Record<string, unknown>)[key] = roles[key];
  if (roles.concordance === true) out.concordance = true;
  for (const key of ["measures", "dimensions", "identifiers"] as const) {
    if (skip.includes(key) || !roles[key]) continue;
    const list: (readonly [string, Measure | Dimension | IdentifierRole])[] = [];
    for (const [column, value] of roles[key] as readonly (readonly [string, Measure | Dimension | IdentifierRole])[]) {
      const made = names(key, [column, ...(key === "measures" ? beside(value as Measure) : [])], column);
      if (!made) continue;
      list.push(Object.freeze([made[0]!, key === "measures" ? moved(value as Measure, made.slice(1)) : value] as const));
      if (from.inferred.has(mark(key, column))) inferred.add(mark(key, made[0]!));
    }
    (out as Record<string, unknown>)[key] = Object.freeze(list);
  }
  for (const key of TIMED) {
    if (out[key] === undefined) continue;
    const without = out.eventTime === undefined ? "eventTime" : IDENTIFY.includes(key) && roles.entityKeys && !out.entityKeys ? "entityKeys" : undefined;
    if (!without) continue;
    drops.push(lost(key, verb, `Requires ${without}, which is not present in the result.`, key === "tieBreakSeq" ? roles.tieBreakSeq : undefined));
    delete out[key];
  }
  if (out.uniqueKeys !== undefined && !out.entityKeys) {
    drops.push(lost("uniqueKeys", verb, "Requires entityKeys, which is not present in the result."));
    delete out.uniqueKeys;
  }
  return { out, inferred, drops };
}

const sameMeasureQualifiers = (a: Extract<Measure, { kind: "additive" }>, b: Extract<Measure, { kind: "additive" }>): boolean =>
  a.unit === b.unit &&
  a.currency === b.currency &&
  (a.unitMultiplier ?? 1) === (b.unitMultiplier ?? 1) &&
  a.currencyColumn === b.currencyColumn &&
  a.unitColumn === b.unitColumn &&
  canonicalText([...(a.qualifiedBy ?? [])].sort()) === canonicalText([...(b.qualifiedBy ?? [])].sort());

/**
 * The additive measure an expression is: a column that is one, or the sum or the difference of expressions that
 * are, of one unit, currency, unitMultiplier, and companion columns (§8.1). `leaves` takes the columns it is made of.
 */
function additive(root: Node, measures: ReadonlyMap<string, Measure>, leaves: string[]): Measure | undefined {
  let found: Extract<Measure, { kind: "additive" }> | undefined;
  const todo: Node[] = [root];
  while (todo.length) {
    const node = unwrapNode(todo.pop()!, "numeric")!;
    if (node.kind === "bin" && (node.op === "ADD" || node.op === "SUB")) todo.push(node.lhs, node.rhs);
    else {
      const column = columnOf(node, "numeric");
      const measure = column === undefined ? undefined : measures.get(column);
      if (measure?.kind !== "additive" || (found && !sameMeasureQualifiers(found, measure))) return undefined;
      found ??= measure;
      leaves.push(column!);
    }
  }
  return found;
}

/** Collect columns pinned to a single constant value via `eq` to a literal or required parameter under `and`. */
function collectPinned(root: Node, into: Set<string>): void {
  const todo: Node[] = [root];
  while (todo.length) {
    const node = todo.pop()!;
    if (node.kind === "bin" && node.op === "AND") {
      todo.push(node.lhs, node.rhs);
    } else if (node.kind === "bin" && node.op === "EQ") {
      const lCol = columnOf(node.lhs);
      const rCol = columnOf(node.rhs);
      if (lCol !== undefined && fixed(node.rhs)) into.add(lCol);
      else if (rCol !== undefined && fixed(node.lhs)) into.add(rCol);
    } else if (node.kind === "in" && node.values.length === 1) {
      const col = columnOf(node.arg);
      const val = node.values[0]!;
      if (col !== undefined && !(val.kind === "param" && val.many) && fixed(val)) into.add(col);
    }
  }
}

/** Whether a criterion bounds `column` from above by something no row decides: `column ≤ x`, `<` or `=`, under any number of `and`. */
export function bounds(root: Node, column: string): boolean {
  const todo: Node[] = [root];
  while (todo.length) {
    const node = todo.pop()!;
    if (node.kind !== "bin") continue;
    if (node.op === "AND") todo.push(node.lhs, node.rhs);
    // Written either way round: `column <= x`, or `x >= column`.
    const sides = /^(LTE?|EQ)$/.test(node.op) ? [node.lhs, node.rhs] : /^GTE?$/.test(node.op) ? [node.rhs, node.lhs] : [];
    for (let i = 0; i < sides.length; i++) {
      const [bounded, by] = [sides[i]!, sides[1 - i]!];
      if ((i === 0 || node.op === "EQ") && bounded.kind === "col" && bounded.name === column && fixed(by)) return true;
    }
  }
  return false;
}

/** No column, and no parameter that may be left out (S26): a value that is the same for every row, and is there. */
function fixed(root: Node): boolean {
  const todo: unknown[] = [root];
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object") continue;
    const node = part as { kind?: string; optional?: boolean };
    if (node.kind === "col" || node.kind === "agg" || node.kind === "window" || node.kind === "shift" || (node.kind === "param" && node.optional)) return false;
    for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
  return true;
}

/** The output that is `max` of `column` over every row of its group: when the group has all happened, and when all of it is known. */
const latest = (measures: readonly Named[], column: string, allowCast?: AllowTemporalCast): string | undefined =>
  measures.find(([, m]) => m.kind === "agg" && m.kernel === "max" && !m.where && temporalColOf(m.args[0], allowCast) === column)?.[0];

/** Companion and qualifier columns on `measure` must be either grouped or pinned when aggregating values (§8.1, `E-ROLE`). */
export function checkCompanions(name: string, column: string, measure: Measure, allowedCols: ReadonlySet<string>): void {
  for (const companion of companionCols(measure)) {
    if (!allowedCols.has(companion)) {
      fail("E-ROLE", `Measure ${quote(name)} aggregates ${quote(column)}, whose companion column ${quote(companion)} is neither a group key nor pinned to a single value.`);
    }
  }
}

/** A measure aggregated against its kind does not compile (§8.1, `E-ROLE`). */
function admit(name: string, kernel: string, weight: Node | undefined, column: string, measure: Measure, instant: boolean, allowedCols: ReadonlySet<string>, eventTimeDrop?: string): void {
  if (measure.kind === "nonAdditive" && /^(sum|mean|ewm|wavg)$/.test(kernel)) {
    fail("E-ROLE", `Measure ${quote(name)} cannot apply ${kernel}() to column ${quote(column)}, which is non-additive${measure.reason ? ` (${measure.reason})` : ""}.`);
  }
  // A level summed at one instant, the event time a group key, is a total across entities, and carries no role (decision 0057).
  if (measure.kind === "snapshot" && kernel === "sum" && !instant) {
    fail("E-ROLE", `Measure ${quote(name)} sums snapshot column ${quote(column)}: snapshots can only be summed at a single instant (with eventTime in the group keys${eventTimeDrop ? `; ${eventTimeDrop}` : ""}).`);
  }
  if (measure.kind === "ratio" && /^(sum|mean|ewm|wavg)$/.test(kernel) && !(kernel === "wavg" && columnOf(weight, "numeric") === measure.denominator)) {
    fail("E-ROLE", `Measure ${quote(name)} cannot apply ${kernel}() to ratio column ${quote(column)} (${quote(measure.numerator)} / ${quote(measure.denominator)}).`);
  }
  if (!/^(count|nunique)$/.test(kernel)) checkCompanions(name, column, measure, allowedCols);
}

/** Check every `agg` leaf inside `root` against `measures` for `E-ROLE` (§8.1, decision 0090). */
function checkAggs(name: string, root: Node, measures: ReadonlyMap<string, Measure>, instant: boolean, allowedCols: ReadonlySet<string>, eventTimeDrop?: string): void {
  if (!measures.size) return;
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object" || seen.has(part)) continue;
    seen.add(part);
    const n = part as Node;
    if (n.kind === "lambda" || n.kind === "window" || n.kind === "subquery") continue;
    if (n.kind === "inSubquery") {
      todo.push(n.arg);
      continue;
    }
    if (n.kind === "agg") {
      const [arg, weight] = n.args;
      const column = columnOf(arg, "any");
      const of = column === undefined ? undefined : measures.get(column);
      if (of) admit(name, n.kernel, weight, column!, of, instant, allowedCols, eventTimeDrop);
      else if (!/^(count|nunique)$/.test(n.kernel)) {
        const inner = unwrapNode(arg, "numeric");
        if (inner?.kind === "bin") {
          const leaves: string[] = [];
          const comp = additive(inner, measures, leaves);
          if (comp && leaves.length) checkCompanions(name, leaves[0]!, comp, allowedCols);
        }
      }
      continue;
    }
    for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
}

/** True when `node` is a single-measure expression transformed only by constants, casts, sign/abs, rounding, or fillNull (decision 0201). */
function derivedMeasureCol(root: Node | undefined): string | undefined {
  if (!root || columnOf(root, "any") !== undefined) return undefined;
  const unwrap = (node: Node | undefined): string | undefined => {
    let cur = node;
    while (cur) {
      if (cur.kind === "col") return cur.name;
      if (cur.kind === "cast") {
        cur = cur.arg;
        continue;
      }
      if (cur.kind === "unary" && /^(NAN_TO_NULL|FINITE_OR_NULL|NEG|ABS)$/.test(cur.op)) {
        cur = cur.arg;
        continue;
      }
      if (cur.kind === "builtin" && /^(round|floor|ceil)$/.test(cur.name) && cur.args.length === 1) {
        cur = cur.args[0];
        continue;
      }
      if (
        cur.kind === "case" &&
        cur.branches.length === 1 &&
        cur.otherwise !== null &&
        cur.branches[0]![0].kind === "unary" &&
        cur.branches[0]![0].op === "IS_NULL" &&
        fixed(cur.branches[0]![1])
      ) {
        const tested = cur.branches[0]![0].arg;
        if (canonicalText(tested) === canonicalText(cur.otherwise)) {
          cur = cur.otherwise;
          continue;
        }
      }
      if (cur.kind === "bin" && /^(ADD|SUB|MUL|DIV|DIV_OR_NULL|DIV_OR_ZERO|INT_DIV_OR_NULL|MOD_OR_NULL|POW)$/.test(cur.op)) {
        const lFixed = fixed(cur.lhs);
        const rFixed = fixed(cur.rhs);
        if (lFixed && !rFixed) {
          cur = cur.rhs;
          continue;
        }
        if (rFixed && !lFixed) {
          cur = cur.lhs;
          continue;
        }
        return undefined;
      }
      if (cur.kind === "decimalDiv") {
        const lFixed = fixed(cur.num);
        const rFixed = fixed(cur.den);
        if (lFixed && !rFixed) {
          cur = cur.den;
          continue;
        }
        if (rFixed && !lFixed) {
          cur = cur.num;
          continue;
        }
        return undefined;
      }
      return undefined;
    }
    return undefined;
  };
  return unwrap(root);
}

/** Human-readable reason when aggregating bare `column` with `measure` under `kernel` would violate `E-ROLE` (decision 0201). */
function roleViolationReason(name: string, kernel: string, weight: Node | undefined, column: string, measure: Measure, instant: boolean, allowedCols: ReadonlySet<string>): string | undefined {
  if (measure.kind === "nonAdditive" && /^(sum|mean|ewm|wavg)$/.test(kernel)) {
    return `Measure ${quote(name)} applies ${kernel}() to a derived expression over non-additive column ${quote(column)}${measure.reason ? ` (${measure.reason})` : ""} (§8.1).`;
  }
  if (measure.kind === "snapshot" && kernel === "sum" && !instant) {
    return `Measure ${quote(name)} sums a derived expression over snapshot column ${quote(column)} without eventTime in the group keys (§8.1).`;
  }
  if (measure.kind === "ratio" && /^(sum|mean|ewm|wavg)$/.test(kernel) && !(kernel === "wavg" && columnOf(weight, "numeric") === measure.denominator)) {
    return `Measure ${quote(name)} applies ${kernel}() to a derived expression over ratio column ${quote(column)} (${quote(measure.numerator)} / ${quote(measure.denominator)}) (§8.1).`;
  }
  if (!/^(count|nunique)$/.test(kernel)) {
    for (const companion of companionCols(measure)) {
      if (!allowedCols.has(companion)) {
        return `Measure ${quote(name)} applies ${kernel}() to a derived expression over ${measure.kind} column ${quote(column)}, whose companion column ${quote(companion)} is neither a group key nor pinned to a single value (§8.1).`;
      }
    }
  }
  return undefined;
}

function collectDerivedAggs(name: string, root: Node, measures: ReadonlyMap<string, Measure>, instant: boolean, allowedCols: ReadonlySet<string>, out: string[]): void {
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object" || seen.has(part)) continue;
    seen.add(part);
    const n = part as Node;
    if (n.kind === "lambda" || n.kind === "window" || n.kind === "subquery") continue;
    if (n.kind === "inSubquery") {
      todo.push(n.arg);
      continue;
    }
    if (n.kind === "agg") {
      const [arg, weight] = n.args;
      const column = derivedMeasureCol(arg);
      const of = column === undefined ? undefined : measures.get(column);
      if (of) {
        const msg = roleViolationReason(name, n.kernel, weight, column!, of, instant, allowedCols);
        if (msg) out.push(msg);
      }
      continue;
    }
    for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
}

function collectWindowDerived(
  name: string,
  root: Node,
  measures: ReadonlyMap<string, Measure>,
  eventTime: string | undefined,
  pinned: ReadonlySet<string>,
  out: string[],
): void {
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object" || seen.has(part)) continue;
    seen.add(part);
    const n = part as Node;
    if (n.kind === "lambda" || n.kind === "subquery") continue;
    if (n.kind === "inSubquery") {
      todo.push(n.arg);
      continue;
    }
    if (n.kind === "window") {
      const byCols = n.scope.by.map((b) => columnOf(b)).filter((c): c is string => c !== undefined);
      const instant = n.scope.kind === "over" && eventTime !== undefined && (byCols.includes(eventTime) || pinned.has(eventTime));
      collectDerivedAggs(name, n.body, measures, instant, new Set<string>([...pinned, ...byCols]), out);
      continue;
    }
    for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
}

/** Collect `A-ROLE-DERIVED` advisory messages for an `aggregate`, `project`, `filter`, or `sort` (window) node (decision 0201, #597). */
export function derivedRoleAdvisories(node: PlanNode, from: Facts): readonly string[] {
  const { roles } = from;
  if (!roles.measures?.length) return [];
  const measures = new Map<string, Measure>(roles.measures);
  const out: string[] = [];
  if (node.kind === "aggregate") {
    const hasModifier = node.modifier !== undefined;
    const kept = new Set<string>();
    for (const [, key] of node.keys) {
      const col = columnOf(key);
      if (col !== undefined) kept.add(col);
    }
    const asKey = !hasModifier && !node.bucket && roles.eventTime !== undefined && kept.has(roles.eventTime);
    const singleInstant = asKey || (!node.bucket && roles.eventTime !== undefined && from.pinned.has(roles.eventTime));
    const allowedCols = new Set<string>([...(hasModifier ? [] : kept), ...from.pinned]);
    for (const [name, m] of node.measures) collectDerivedAggs(name, m, measures, singleInstant, allowedCols, out);
  } else if (node.kind === "project") {
    for (const [name, expr] of node.exprs) collectWindowDerived(name, expr, measures, roles.eventTime, from.pinned, out);
  } else if (node.kind === "filter") {
    for (const predicate of node.predicates) collectWindowDerived("filter", predicate, measures, roles.eventTime, from.pinned, out);
  } else if (node.kind === "sort") {
    for (const key of node.keys) collectWindowDerived("sortBy", key.expr, measures, roles.eventTime, from.pinned, out);
  }
  return out;
}

/** Check every `window` expression inside a projection, filter/qualify predicate, or sort key for `E-ROLE` (§8.1, decision 0090). */
function checkWindowRoles(name: string, root: Node, measures: ReadonlyMap<string, Measure>, eventTime: string | undefined, pinned: ReadonlySet<string>, eventTimeDrop?: string): void {
  if (!measures.size) return;
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object" || seen.has(part)) continue;
    seen.add(part);
    const n = part as Node;
    if (n.kind === "lambda" || n.kind === "subquery") continue;
    if (n.kind === "inSubquery") {
      todo.push(n.arg);
      continue;
    }
    if (n.kind === "window") {
      // Snapshot sum is admitted at one instant only: over({ by }) partitioned on eventTime (decision 0057, 0090).
      const byCols = n.scope.by.map((b) => columnOf(b)).filter((c): c is string => c !== undefined);
      const instant = n.scope.kind === "over" && eventTime !== undefined && (byCols.includes(eventTime) || pinned.has(eventTime));
      checkAggs(name, n.body, measures, instant, new Set<string>([...pinned, ...byCols]), eventTimeDrop);
      continue;
    }
    for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
}

const SYNTH_ADDITIVE: Measure = Object.freeze({ kind: "additive" });

/**
 * True when `sum(arg)` can safely synthesize an inferred `{ kind: "additive" }` measure role (§8.1, decision 0230):
 * no referenced column carries an existing measure role in `before` (preserving decision 0057 for single-instant
 * snapshots, mismatched-unit `additive + additive`, and explicit companions), and bare columns have numeric/bool/`any` type.
 */
function canSynthesizeSumAdditive(
  arg: Node,
  before: ReadonlyMap<string, Measure>,
  inputCols?: readonly { readonly name: string; readonly rt: RType }[],
): boolean {
  const column = columnOf(arg, "numeric");
  if (column !== undefined) {
    if (before.has(column)) return false;
    if (inputCols) {
      const col = inputCols.find((c) => c.name === column);
      if (col && !/^(int|float|decimal|bool|any)$/.test(col.rt.kind)) return false;
    }
    return true;
  }
  const todo: unknown[] = [arg];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object" || seen.has(part)) continue;
    seen.add(part);
    const n = part as Node;
    if (n.kind === "lambda" || n.kind === "window" || n.kind === "subquery") continue;
    if (n.kind === "inSubquery") {
      todo.push(n.arg);
      continue;
    }
    if (n.kind === "col") {
      if (before.has(n.name)) return false;
      continue;
    }
    for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
  return true;
}

function aggregate(
  node: Extract<PlanNode, { kind: "aggregate" }>,
  from: Facts,
  verb: number,
  allowCast?: AllowTemporalCast,
  inputCols?: readonly { readonly name: string; readonly rt: RType }[],
): Facts {
  const { roles } = from;
  const hasModifier = node.modifier !== undefined;
  const modLabel = node.modifier === "rollup" ? "withRollup()" : "withCube()";
  // A key that is a column and nothing else is that column, under the key's name.
  // Lossless temporal casts also preserve clock-role group keys (decision 0226).
  const kept = new Map<string, string>();
  const keptTemporal = new Map<string, string>();
  for (const [name, key] of node.keys) {
    const column = columnOf(key);
    const temporalCol = temporalColOf(key, allowCast);
    if (column !== undefined && (!kept.has(column) || name === column)) kept.set(column, name);
    if (temporalCol !== undefined && (!keptTemporal.has(temporalCol) || name === temporalCol)) keptTemporal.set(temporalCol, name);
  }
  const carriedKeys = hasModifier ? new Map<string, string>() : kept;
  const carriedTemporalKeys = hasModifier ? new Map<string, string>() : keptTemporal;
  const bucket = node.bucket?.on.kind === "col" ? node.bucket.on.name : undefined;
  const { out, inferred, drops } = carry(
    from,
    verb,
    (column, role) =>
      role === "eventTime" && bucket !== undefined
        ? bucket
        : (CLOCK_ROLES.has(role) ? carriedTemporalKeys.get(column) : carriedKeys.get(column)) ??
          (role === "eventTime" || role === "knownAt" || role === "recordedAt" ? latest(node.measures, column, allowCast) : undefined),
    (column, role) =>
      hasModifier && (kept.has(column) || (CLOCK_ROLES.has(role) && keptTemporal.has(column)))
        ? `${modLabel} null-fills group key ${quote(column)} in subtotal and grand-total rows.`
        : role === "eventTime" || role === "knownAt" || role === "recordedAt"
          ? `${quote(column)} is neither a group key nor aggregated with max().`
          : `${quote(column)} is not a group key.`,
    bucket !== undefined ? ["measures", "validInterval"] : ["measures"],
  );
  // A resample makes its bucket the event time and validInterval, and the bucket end its knownAt where the input had none (decision 0085, §8.1).
  if (bucket !== undefined) {
    const b = node.bucket!;
    out.eventTime = bucket;
    inferred.delete("eventTime");
    out.validInterval = Object.freeze({ column: bucket, step: b.every, label: b.label });
    inferred.delete("validInterval");
    if (!roles.knownAt && !roles.assumedLag) {
      out.knownAt = Object.freeze({
        column: bucket,
        ...(b.label === "left" ? { offset: b.every } : {}),
        ...(from.folded ? { collapsed: true as const } : {}),
      });
      inferred.delete("knownAt");
    }
  }
  // Only as a key (without rollup/cube subtotals) is the event time the time of every row of the group.
  const asKey = !hasModifier && bucket === undefined && roles.eventTime !== undefined && keptTemporal.has(roles.eventTime);
  const singleInstant = asKey || (bucket === undefined && roles.eventTime !== undefined && from.pinned.has(roles.eventTime));
  for (const key of TIMED) {
    if (out[key] === undefined || asKey) continue;
    drops.push(lost(key, verb, "Requires eventTime to be a group key.", key === "tieBreakSeq" ? roles.tieBreakSeq : undefined));
    delete out[key];
  }
  if (out.appendOnly) {
    delete out.appendOnly;
    drops.push(lost("appendOnly", verb, "Aggregated groups can change as new rows arrive."));
  }
  if (out.concordance) {
    delete out.concordance;
    drops.push(lost("concordance", verb, "Aggregated rows do not preserve table-level concordance."));
  }
  const before = new Map(roles.measures ?? []);
  const allowedCols = new Set<string>([...(hasModifier ? [] : kept.keys()), ...from.pinned]);
  const eventTimeDrop = roles.eventTime === undefined ? roleDropNote(from, ["eventTime"]) : undefined;
  const carried = new Set<string>();
  const measures: (readonly [string, Measure])[] = [];
  for (const [name, m] of node.measures) {
    checkAggs(name, m, before, singleInstant, allowedCols, eventTimeDrop);
    if (hasModifier || m.kind !== "agg") continue;
    const [arg] = m.args;
    const column = columnOf(arg, "numeric");
    const of = column === undefined ? undefined : before.get(column);
    const leaves: string[] = [];
    const sum = m.kernel === "sum" && !m.distinct && arg ? additive(arg, before, leaves) : undefined;
    const level = of?.kind === "snapshot" && /^(mean|first|last|argMax|argMin)$/.test(m.kernel) && !m.distinct && of.entityKey.every((key) => kept.has(key)) ? of : undefined;
    if (level) leaves.push(column!);
    let keptMeasure = sum ?? level;
    let synthesized = false;
    if (!keptMeasure && !m.distinct) {
      if (m.kernel === "count") {
        keptMeasure = SYNTH_ADDITIVE;
        synthesized = true;
      } else if (m.kernel === "sum" && arg && m.options?.minCount === undefined && canSynthesizeSumAdditive(arg, before, inputCols)) {
        keptMeasure = SYNTH_ADDITIVE;
        synthesized = true;
      }
    }
    if (!keptMeasure) continue;
    measures.push(Object.freeze([name, synthesized ? keptMeasure : carriedMeasure(keptMeasure, kept)] as const));
    // Synthesized count()/sum() roles and measures built solely from inferred inputs carry inferred standing (§8.1).
    if (synthesized || leaves.every((leaf) => from.inferred.has(mark("measures", leaf)))) inferred.add(mark("measures", name));
    for (const leaf of leaves) carried.add(leaf);
  }
  const dropMeasureReason = hasModifier
    ? `${modLabel} emits overlapping subtotal and grand-total rows, invalidating downstream measure aggregation.`
    : "Not preserved by any output measure (additive measures require sum(); snapshots require mean(), first(), last(), argMax(), or argMin() grouped by their entityKey).";
  for (const [column] of roles.measures ?? []) if (!carried.has(column)) drops.push(lost("measures", verb, dropMeasureReason, column));
  out.measures = Object.freeze(measures);
  const nextPinned = new Set<string>();
  for (const c of from.pinned) {
    const mapped = carriedKeys.get(c);
    if (mapped !== undefined) nextPinned.add(mapped);
  }
  const nextBounded = new Set<string>();
  for (const c of from.boundedCols) {
    const mapped = carriedKeys.get(c);
    if (mapped !== undefined) nextBounded.add(mapped);
  }
  if (!hasModifier) {
    for (const [name, key] of node.keys) {
      const srcCol = temporalColOf(key, allowCast);
      if (srcCol !== undefined && from.pinned.has(srcCol)) nextPinned.add(name);
      if (srcCol !== undefined && from.boundedCols.has(srcCol)) nextBounded.add(name);
    }
  }
  return after(from, verb, out, inferred, drops, out.knownAt !== undefined && from.bounded, from.folded, nextPinned, out.recordedAt !== undefined && from.boundedRecorded, from.foldedRecorded, nextBounded);
}

function project(node: Extract<PlanNode, { kind: "project" }>, from: Facts, verb: number, allowCast?: AllowTemporalCast): Facts {
  const select = node.mode === "select";
  // In `select`, a column remains where an output is that column and nothing else: under its own name if one is, and else the
  // first. In `assign`, unless it is given a value that is not its own. Pure numeric casts preserve measure roles so casting
  // a measure cannot bypass downstream `E-ROLE` checks; any cast preserves identifier scheme roles; lossless temporal casts
  // (`safeTemporalCastChain`) preserve clock and temporal-order roles (decision 0226).
  const kept = new Map<string, string>();
  const keptMeasure = new Map<string, string>();
  const keptId = new Map<string, string>();
  const keptTemporal = new Map<string, string>();
  const assigned = new Set<string>();
  const assignedMeasure = new Set<string>();
  const assignedId = new Set<string>();
  const assignedTemporal = new Set<string>();
  const before = new Map(from.roles.measures ?? []);
  const eventTimeDrop = from.roles.eventTime === undefined ? roleDropNote(from, ["eventTime"]) : undefined;
  for (const [name, value] of node.exprs) {
    checkWindowRoles(name, value, before, from.roles.eventTime, from.pinned, eventTimeDrop);
    const column = columnOf(value);
    const measureCol = columnOf(value, "numeric");
    const idCol = columnOf(value, "any");
    const temporalCol = temporalColOf(value, allowCast);
    if (!select) {
      if (column !== name) assigned.add(name);
      if (measureCol !== name) assignedMeasure.add(name);
      if (idCol !== name) assignedId.add(name);
      if (temporalCol !== name) assignedTemporal.add(name);
    } else {
      if (column !== undefined && (!kept.has(column) || name === column)) kept.set(column, name);
      if (measureCol !== undefined && (!keptMeasure.has(measureCol) || name === measureCol)) keptMeasure.set(measureCol, name);
      if (idCol !== undefined && (!keptId.has(idCol) || name === idCol)) keptId.set(idCol, name);
      if (temporalCol !== undefined && (!keptTemporal.has(temporalCol) || name === temporalCol)) keptTemporal.set(temporalCol, name);
    }
  }
  const to = (column: string, role: Key): string | undefined =>
    role === "measures"
      ? select ? keptMeasure.get(column) : assignedMeasure.has(column) ? undefined : column
      : role === "identifiers"
        ? select ? keptId.get(column) : assignedId.has(column) ? undefined : column
        : CLOCK_ROLES.has(role)
          ? select ? keptTemporal.get(column) : assignedTemporal.has(column) ? undefined : column
          : select ? kept.get(column) : assigned.has(column) ? undefined : column;
  const { out, inferred, drops } = carry(
    from,
    verb,
    to,
    (column) => (select ? `${quote(column)} is not selected.` : `${quote(column)} is assigned a new value.`),
  );
  // A new column that is a sum or a difference of additive measures is one (§8.1). Everything else new has no role.
  const measures = new Map(out.measures ?? []);
  for (const [name, value] of node.exprs) {
    const inner = unwrapNode(value, "numeric");
    const leaves: string[] = [];
    const sum = inner?.kind === "bin" ? additive(inner, before, leaves) : undefined;
    if (!sum) continue;
    const companions = beside(sum).map((c) => to(c, "measures"));
    if (companions.some((c) => c === undefined)) continue;
    const remapped = moved(sum, companions as string[]);
    measures.set(name, remapped);
    if (leaves.every((leaf) => from.inferred.has(mark("measures", leaf)))) inferred.add(mark("measures", name));
    // A column that was that measure and is assigned one again lost nothing.
    const prev = before.get(name);
    const sameAsPrev = prev?.kind === "additive" && sum.kind === "additive" && sameMeasureQualifiers(prev, sum);
    const at = drops.findIndex((drop) => drop.role === "measures" && drop.column === name && sameAsPrev);
    if (at >= 0) drops.splice(at, 1);
  }
  if (measures.size) out.measures = listOf(measures);
  const nextPinned = new Set<string>();
  for (const c of from.pinned) {
    const mapped = select ? kept.get(c) : assigned.has(c) ? undefined : c;
    if (mapped !== undefined) nextPinned.add(mapped);
  }
  const nextBounded = new Set<string>();
  for (const c of from.boundedCols) {
    const mapped = select ? kept.get(c) : assigned.has(c) ? undefined : c;
    if (mapped !== undefined) nextBounded.add(mapped);
  }
  for (const [name, value] of node.exprs) {
    const srcCol = temporalColOf(value, allowCast);
    if (srcCol !== undefined && from.pinned.has(srcCol)) nextPinned.add(name);
    if (srcCol !== undefined && from.boundedCols.has(srcCol)) nextBounded.add(name);
  }
  return after(from, verb, out, inferred, drops, out.knownAt !== undefined && from.bounded, from.folded, nextPinned, out.recordedAt !== undefined && from.boundedRecorded, from.foldedRecorded, nextBounded);
}

const sameVal = (a: unknown, b: unknown): boolean => canonicalText(a ?? null) === canonicalText(b ?? null);
const knownKey = (k: Roles["knownAt"]): unknown => (k ? [k.column, k.offset ?? null] : undefined);
const clockCol = (k: Key, r: Roles): string | undefined =>
  k === "knownAt" ? r.knownAt?.column : k === "recordedAt" ? r.recordedAt?.column : k === "eventTime" || k === "tieBreakSeq" ? (r[k] as string | undefined) : k === "validInterval" && r.validInterval && !Array.isArray(r.validInterval) ? (r.validInterval as { readonly column: string }).column : undefined;
const clockCols = (k: Key, r: Roles): readonly string[] => {
  const v = r[k];
  if (v === undefined) return [];
  if (k === "entityKeys") return v as readonly string[];
  if (k === "validInterval" && Array.isArray(v)) return v as readonly string[];
  const c = clockCol(k, r);
  return c === undefined ? [] : [c];
};

/**
 * The roles of a join: the clocks of the left side, and the measures and dimensions of each (§8.1). `taken` says whether the
 * left has a column of a name; `once`, that the right side's keys tell its rows apart or the join validates that they do (S7,
 * §8.4), so no left row meets two.
 */
function join(node: Extract<PlanNode, { kind: "join" | "asofJoin" }>, left: Facts, right: Facts, verb: number, taken: (name: string) => boolean, once: boolean): Facts {
  const out: Out = { ...left.roles };
  const inferred = new Set(left.inferred);
  const drops: RoleDrop[] = [];
  const asof = node.kind === "asofJoin";
  const none = node.how === "semi" || node.how === "anti";
  const go = (key: Key, reason: string): void => {
    if (out[key] === undefined) return;
    delete out[key];
    drops.push(
      lost(
        key,
        verb,
        reason,
        key === "knownAt"
          ? left.roles.knownAt!.column
          : key === "recordedAt"
            ? left.roles.recordedAt!.column
            : key === "tieBreakSeq"
              ? left.roles.tieBreakSeq
              : undefined,
      ),
    );
  };
  const later = node.kind === "join" && node.knownAt !== undefined;
  const recLater = node.kind === "join" && node.recordedAt !== undefined;
  const asofKeepKnownAt =
    node.kind === "asofJoin" &&
    node.direction === "backward" &&
    !right.roles.assumedLag &&
    left.roles.knownAt !== undefined &&
    !left.roles.knownAt.offset &&
    right.roles.knownAt !== undefined &&
    !right.roles.knownAt.offset &&
    node.time[0] === left.roles.knownAt.column &&
    node.time[1] === right.roles.knownAt.column;
  const asofKeepRecordedAt =
    node.kind === "asofJoin" &&
    left.roles.recordedAt !== undefined &&
    !left.roles.recordedAt.offset &&
    right.roles.recordedAt !== undefined &&
    !right.roles.recordedAt.offset &&
    ((node.recordedAt !== undefined &&
      "left" in node.recordedAt &&
      node.recordedAt.left === left.roles.recordedAt.column &&
      node.recordedAt.right === right.roles.recordedAt.column) ||
      (node.direction === "backward" &&
        node.time[0] === left.roles.recordedAt.column &&
        node.time[1] === right.roles.recordedAt.column));
  const again = { left: !asof && !none && !once && node.expect !== "1:1" && node.expect !== "m:1", right: asof || (node.expect !== "1:1" && node.expect !== "1:m") };
  if (!asof && node.how === "full") {
    const onSet = new Set(node.on);
    const fOut: Out = {};
    const fInf = new Set<string>();
    const fDrops: RoleDrop[] = [];
    const rTo = (c: string): string => (onSet.has(c) ? c : taken(c) ? c + node.rightSuffix : c);
    for (const k of ORDER) {
      if (k === "measures" || k === "dimensions" || k === "identifiers") continue;
      const [lv, rv] = [left.roles[k], right.roles[k]];
      if (lv === undefined && rv === undefined) continue;
      const agree =
        k === "knownAt" || k === "recordedAt"
          ? sameVal(knownKey(left.roles[k]), knownKey(right.roles[k]))
          : sameVal(lv, rv);
      if (!IDENTIFY.includes(k) && !(ARRIVING as readonly Key[]).includes(k) && lv !== undefined && rv !== undefined && agree && clockCols(k, left.roles).every((c) => onSet.has(c)) && (k !== "assumedLag" || fOut.eventTime !== undefined)) {
        (fOut as Record<string, unknown>)[k] = lv;
        if (left.inferred.has(k) && right.inferred.has(k)) fInf.add(k);
      } else {
        fDrops.push(lost(k, verb, "Full join keeps clock roles only when both sides declare the same role on join keys, and drops tieBreakSeq, uniqueOrder, uniqueKeys, appendOnly, and lateness.", clockCol(k, left.roles) ?? clockCol(k, right.roles)));
      }
    }
    for (const kind of ["measures", "dimensions", "identifiers"] as const) {
      const [lm, rm] = [new Map<string, Measure | Dimension | IdentifierRole>(left.roles[kind] ?? []), new Map<string, Measure | Dimension | IdentifierRole>(right.roles[kind] ?? [])];
      const kept = new Map<string, Measure | Dimension | IdentifierRole>();
      for (const [src, side, facts] of [[lm, "left", left], [rm, "right", right]] as const) {
        for (const [col, val] of src) {
          if (onSet.has(col)) continue;
          if (kind === "measures" && again[side] && (val as Measure).kind === "additive") {
            fDrops.push(lost("measures", verb, `Join may duplicate ${side}-side rows, invalidating additive aggregation.`, col));
            continue;
          }
          const name = side === "left" ? col : rTo(col);
          const remap = (c: string): string => (side === "left" ? c : rTo(c));
          const m = val as Measure;
          kept.set(name, kind !== "measures" ? val : moved(m, beside(m).map(remap)));
          if (facts.inferred.has(mark(kind, col))) fInf.add(mark(kind, name));
        }
      }
      for (const key of node.on) {
        const [lv, rv] = [lm.get(key), rm.get(key)];
        if (lv === undefined && rv === undefined) continue;
        const addDrop = kind === "measures" && (lv as Measure | undefined)?.kind === "additive" && (again.left || again.right);
        if (lv !== undefined && rv !== undefined && sameVal(lv, rv) && !addDrop) {
          kept.set(key, lv);
          if (left.inferred.has(mark(kind, key)) && right.inferred.has(mark(kind, key))) fInf.add(mark(kind, key));
        } else {
          fDrops.push(lost(kind, verb, addDrop ? "Join may duplicate rows, invalidating additive aggregation." : "Full join keeps a role on a join key only when both sides agree.", key));
        }
      }
      (fOut as Record<string, unknown>)[kind] = listOf(kept);
    }
    return after(left, verb, fOut, fInf, fDrops, left.bounded && right.bounded, left.folded || right.folded, new Set(), left.boundedRecorded && right.boundedRecorded, left.foldedRecorded || right.foldedRecorded, new Set());
  }
  if ((right.roles.knownAt || right.roles.assumedLag) && node.how !== "anti") for (const key of ["knownAt", "assumedLag"] as const) if (!((later || asofKeepKnownAt) && key === "knownAt")) go(key, "Both sides declare row availability; the joined row is available at the later of the two timestamps, which neither single column represents.");
  if (right.roles.recordedAt && node.how !== "anti" && !recLater && !asofKeepRecordedAt) {
    go("recordedAt", "Both sides declare recording timestamps; the joined row is recorded at the later of the two timestamps, which neither single column represents.");
  }
  go("lateness", "New rows arriving on the right side can add or modify joined rows for any eventTime.");
  if (again.left) for (const key of IDENTIFY) go(key, "Join may duplicate left-side rows.");
  const counted = (side: "left" | "right", list: Roles["measures"]): readonly (readonly [string, Measure])[] | undefined =>
    list?.filter(([column, measure]) => {
      if (!again[side] || measure.kind !== "additive") return true;
      drops.push(lost("measures", verb, `Join may duplicate ${side}-side rows, invalidating additive aggregation.`, column));
      return false;
    });
  out.measures = counted("left", out.measures);
  if (!none && out.identifiers?.length && right.roles.identifiers?.length) {
    const onSet = new Set(node.on);
    const rightIds = new Map(right.roles.identifiers);
    const keptIds: (readonly [string, IdentifierRole])[] = [];
    for (const [col, id] of out.identifiers) {
      const rid = onSet.has(col) ? rightIds.get(col) : undefined;
      if (rid !== undefined && !sameVal(id, rid)) {
        drops.push(lost("identifiers", verb, `Join key ${quote(col)} pairs differing identifier schemes.`, col));
        continue;
      }
      keptIds.push(Object.freeze([col, id] as const));
    }
    out.identifiers = Object.freeze(keptIds);
  }
  const append = !asof && (node.how === "inner" || node.how === "semi" || node.how === "cross") && left.roles.appendOnly === true && right.roles.appendOnly === true;
  if (!append && (left.roles.appendOnly || right.roles.appendOnly)) {
    delete out.appendOnly;
    const why = asof ? "Late-arriving right-side rows can change which row matches in an asofJoin." : node.how === "left" || node.how === "anti" ? `Late-arriving right-side rows can modify or remove rows in ${node.how === "anti" ? "an anti" : "a left"} join.` : "Both sides of the join must be append-only.";
    drops.push(lost("appendOnly", verb, why));
  }
  if (!none && out.concordance) {
    delete out.concordance;
    drops.push(lost("concordance", verb, "Non-semi/anti joins do not preserve table-level concordance."));
  }
  const there = (column: string): string | undefined => (none || node.on.includes(column) ? undefined : taken(column) ? column + node.rightSuffix : column);
  const clocks = "Right-side clock roles are not carried across a join (only left-side clocks are kept).";
  const mine = carry(
    none ? right : { ...right, roles: { ...right.roles, measures: counted("right", right.roles.measures) } },
    verb,
    (column, role) => (role === "measures" || role === "dimensions" || role === "identifiers" ? there(column) : undefined),
    (column, role) => (role !== "measures" && role !== "dimensions" && role !== "identifiers" ? clocks : none ? `Right-side columns are not included in ${node.how === "anti" ? "an anti" : "a semi"} join.` : `Right-side join key ${quote(column)} is replaced by the left-side column.`),
  );
  for (const drop of mine.drops) drops.push(TIMED.includes(drop.role) || drop.role === "uniqueKeys" ? lost(drop.role, verb, clocks, drop.column) : drop);
  for (const key of ["measures", "dimensions", "identifiers"] as const) {
    const list = new Map<string, Measure | Dimension | IdentifierRole>(out[key] ?? []);
    for (const [column, value] of (mine.out[key] ?? []) as readonly (readonly [string, Measure | Dimension | IdentifierRole])[]) {
      list.set(column, value);
      if (mine.inferred.has(mark(key, column))) inferred.add(mark(key, column));
    }
    (out as Record<string, unknown>)[key] = listOf(list);
  }
  const nextPinned = new Set(left.pinned);
  if ((node.how === "inner" || node.how === "cross") && !asof) {
    for (const c of right.pinned) {
      const mapped = there(c) ?? (node.on.includes(c) ? c : undefined);
      if (mapped !== undefined) nextPinned.add(mapped);
    }
  }
  const nextBounded = new Set<string>(left.boundedCols);
  if (node.kind === "join" && (node.how === "inner" || node.how === "cross")) {
    for (const c of right.boundedCols) {
      nextBounded.add(node.on.includes(c) ? c : taken(c) ? c + node.rightSuffix : c);
    }
  }
  if (later && !right.bounded && !(right.roles.knownAt && !right.roles.knownAt.offset && right.boundedCols.has(right.roles.knownAt.column))) {
    nextBounded.delete(node.knownAt![0]);
  }
  if (recLater && !right.boundedRecorded && !(right.roles.recordedAt && !right.roles.recordedAt.offset && right.boundedCols.has(right.roles.recordedAt.column))) {
    nextBounded.delete(node.recordedAt![0]);
  }
  return after(
    left,
    verb,
    out,
    inferred,
    drops,
    left.bounded && (!later || right.bounded),
    left.folded || right.folded,
    nextPinned,
    left.boundedRecorded && (!recLater || right.boundedRecorded),
    left.foldedRecorded || right.foldedRecorded,
    nextBounded,
  );
}

/** True when `node` is the internal `union()` / `unionByName()` emitted by `withTotals()` or `summarize({ totals: true })` (decisions 0188, 0224, 0230). */
export function isWithTotalsUnion(node: PlanNode): boolean {
  if (node.kind !== "union" || node.inputs.length !== 2) return false;
  const [left, right] = node.inputs;
  if (!left || !right || left.kind !== "project" || left.mode !== "select" || right.kind !== "project" || right.mode !== "select") {
    return false;
  }
  const dynamicTotals = node.byName === true && node.allowMissing !== false;
  if (dynamicTotals) {
    if (left.exprs.length <= right.exprs.length || right.exprs.length < 2) return false;
  } else {
    if (node.byName || left.exprs.length !== right.exprs.length || left.exprs.length < 2) return false;
  }
  const lastL = left.exprs.at(-1)!;
  const lastR = right.exprs.at(-1)!;
  if (!/^__chdf_is_total_*$/.test(lastL[0]) || lastR[0] !== lastL[0]) return false;
  if (lastL[1].kind !== "lit" || lastL[1].type !== "UInt8" || lastL[1].value !== "0") return false;
  if (lastR[1].kind !== "lit" || lastR[1].type !== "UInt8" || lastR[1].value !== "1") return false;
  return dynamicTotals || right.exprs.some(([, e]) => e.kind === "lit" && e.value === null);
}

/** The roles of a union: each where every input has it, and the same (§8.1). */
function union(node: Extract<PlanNode, { kind: "union" }>, inputs: readonly Facts[], verb: number): Facts {
  const [first, ...rest] = inputs as [Facts, ...Facts[]];
  const totals = isWithTotalsUnion(node);
  const out: Out = {};
  const inferred = new Set<string>();
  const drops: RoleDrop[] = [];
  const differ = "Union inputs do not declare the same role.";
  for (const key of ORDER) {
    if (key === "measures" || key === "dimensions" || key === "identifiers") {
      const lists = inputs.map((input) => new Map<string, Measure | Dimension | IdentifierRole>(input.roles[key] ?? []));
      const list: (readonly [string, Measure | Dimension | IdentifierRole])[] = [];
      for (const column of new Set(lists.flatMap((one) => [...one.keys()]))) {
        if (
          key === "measures" &&
          totals &&
          lists.some((one) => {
            const m = one.get(column) as Measure | undefined;
            return m?.kind === "additive" || m?.kind === "snapshot";
          })
        ) {
          drops.push(lost(key, verb, "withTotals() appends a grand-total row that overlaps detail rows, invalidating additive aggregation.", column));
          continue;
        }
        if (!lists.every((one) => one.has(column) && sameVal(one.get(column), lists[0]!.get(column)))) drops.push(lost(key, verb, differ, column));
        else {
          list.push(Object.freeze([column, lists[0]!.get(column)!] as const));
          if (inputs.every((input) => input.inferred.has(mark(key, column)))) inferred.add(mark(key, column));
        }
      }
      (out as Record<string, unknown>)[key] = Object.freeze(list);
      continue;
    }
    if (inputs.every((input) => input.roles[key] === undefined)) continue;
    const isClock = key === "knownAt" || key === "recordedAt";
    const value = isClock ? knownKey(first.roles[key]) : first.roles[key];
    const twice = IDENTIFY.includes(key);
    if (twice || !rest.every((input) => sameVal(isClock ? knownKey(input.roles[key]) : input.roles[key], value))) {
      const held = inputs.find((input) => input.roles[key] !== undefined)!.roles;
      drops.push(lost(key, verb, twice ? "Union inputs may contain duplicate rows across branches." : differ, clockCol(key, held)));
    } else {
      (out as Record<string, unknown>)[key] = first.roles[key];
      if (inputs.every((input) => input.inferred.has(key))) inferred.add(key);
    }
  }
  if (inputs.every((input) => input.roles.concordance === true)) out.concordance = true;
  for (const key of TIMED) {
    if (out[key] === undefined || out.eventTime !== undefined) continue;
    drops.push(lost(key, verb, "Requires eventTime, which is not present in the union result.", key === "tieBreakSeq" ? out.tieBreakSeq : undefined));
    delete out[key];
  }
  const nextBounded = new Set<string>();
  if (inputs.length > 0) {
    for (const c of inputs[0]!.boundedCols) {
      if (inputs.every((inp) => inp.boundedCols.has(c))) nextBounded.add(c);
    }
  }
  return after(
    first,
    verb,
    out,
    inferred,
    drops,
    inputs.every((input) => input.bounded),
    inputs.some((input) => input.folded),
    new Set(),
    inputs.every((input) => input.boundedRecorded),
    inputs.some((input) => input.foldedRecorded),
    nextBounded,
  );
}

/**
 * The roles of the frame a node makes, from those of the frames it reads: its source, the two sides of a join, the
 * inputs of a union. `taken` says whether the left side of a join has a column of a name, which decides what the
 * right side's columns are called (S9), and `once` that the right side's keys tell its rows apart (S7). Throws `E-ROLE` for a
 * measure aggregated against its kind.
 */
export function step(
  node: PlanNode,
  inputs: readonly Facts[],
  taken: (name: string) => boolean = () => false,
  once = false,
  inputCols?: readonly { readonly name: string; readonly rt: RType }[],
): Facts {
  const from = inputs[0]!;
  const verb = from.verb + 1;
  const folds = node.kind === "latestBy" || (node.kind === "limitBy" && node.n > 0);
  // Nothing in, nothing out: only a declaration, filter (which can pin/bound columns), and bucket make facts where there were none. A frame with no role is
  // folded all the same by a pick of the latest row (latestBy/limitBy/dedup), for the `knownAt` / `recordedAt` it may be given later.
  if (inputs.every((input) => input.roles === NO_ROLES && input.pinned.size === 0 && input.boundedCols.size === 0) && node.kind !== "annotate" && node.kind !== "filter" && node.kind !== "aggregate") {
    return {
      ...from,
      folded: folds || inputs.some((input) => input.folded),
      foldedRecorded: folds || inputs.some((input) => input.foldedRecorded),
      verb,
    };
  }
  /** Without `appendOnly` and `lateness`, where a verb can change or remove a row of any event time as rows arrive; folded too, where it folds. */
  const without = (reason: string, folded = from.folded, foldedRecorded = from.foldedRecorded): Facts => {
    const out: Out = { ...from.roles };
    const drops = ARRIVING.filter((key) => out[key]).map((key) => lost(key, verb, reason));
    for (const key of ARRIVING) delete out[key];
    return after(from, verb, out, from.inferred, drops, from.bounded, folded, from.pinned, from.boundedRecorded, foldedRecorded);
  };
  const allowCast = makeAllowTemporalCast(inputCols);
  switch (node.kind) {
    case "filter": {
      const before = new Map(from.roles.measures ?? []);
      if (before.size) {
        const eventTimeDrop = from.roles.eventTime === undefined ? roleDropNote(from, ["eventTime"]) : undefined;
        for (const predicate of node.predicates) {
          checkWindowRoles("filter", predicate, before, from.roles.eventTime, from.pinned, eventTimeDrop);
        }
      }
      const known = from.roles.knownAt && !from.roles.knownAt.offset ? from.roles.knownAt.column : undefined;
      const rec = from.roles.recordedAt && !from.roles.recordedAt.offset ? from.roles.recordedAt.column : undefined;
      const pinned = new Set(from.pinned);
      const boundedCols = new Set(from.boundedCols);
      for (const predicate of node.predicates) {
        collectPinned(predicate, pinned);
        collectBounded(predicate, boundedCols, allowCast);
      }
      return {
        ...from,
        bounded: from.bounded || (known !== undefined && (boundedCols.has(known) || node.predicates.some((predicate) => bounds(peelTemporal(predicate, allowCast), known)))),
        boundedRecorded: from.boundedRecorded || (rec !== undefined && (boundedCols.has(rec) || node.predicates.some((predicate) => bounds(peelTemporal(predicate, allowCast), rec)))),
        pinned,
        boundedCols,
        verb,
      };
    }
    case "project":
      return project(node, from, verb, allowCast);
    case "drop": {
      const gone = new Set(node.names);
      const made = carry(from, verb, (column) => (gone.has(column) ? undefined : column), (column) => `${quote(column)} is dropped.`);
      const pinned = new Set([...from.pinned].filter((c) => !gone.has(c)));
      const boundedCols = new Set([...from.boundedCols].filter((c) => !gone.has(c)));
      return after(from, verb, made.out, made.inferred, made.drops, from.bounded, from.folded, pinned, from.boundedRecorded, from.foldedRecorded, boundedCols);
    }
    case "rename": {
      const to = new Map(node.pairs);
      const made = carry(from, verb, (column) => to.get(column) ?? column, () => "");
      const pinned = new Set([...from.pinned].map((c) => to.get(c) ?? c));
      const boundedCols = new Set([...from.boundedCols].map((c) => to.get(c) ?? c));
      return after(from, verb, made.out, made.inferred, made.drops, from.bounded, from.folded, pinned, from.boundedRecorded, from.foldedRecorded, boundedCols);
    }
    case "aggregate":
      return aggregate(node, from, verb, allowCast, inputCols);
    case "limit":
      return without("limit()/limitBy() can evict existing rows as new rows arrive.");
    case "limitBy":
      return without(
        "limit()/limitBy() can evict existing rows as new rows arrive.",
        node.n > 0 ? from.folded || !(from.roles.knownAt && from.bounded) : from.folded,
        node.n > 0 ? from.foldedRecorded || !(from.roles.recordedAt && from.boundedRecorded) : from.foldedRecorded,
      );
    case "latestBy":
      // The latest row of each key, and so of every revision of it, unless a filter beneath held them to an instant (§8.1).
      return without(
        "latestBy() replaces the selected row for a key as newer rows arrive.",
        from.folded || !(from.roles.knownAt && from.bounded),
        from.foldedRecorded || !(from.roles.recordedAt && from.boundedRecorded),
      );
    case "distinct": {
      // A row of the result stands for every row equal to it, so a column that added up no longer does. A level and a ratio are what they were.
      const measures = from.roles.measures ?? [];
      const sums = measures.filter(([, measure]) => measure.kind === "additive");
      if (!sums.length) return { ...from, verb };
      const inferred = new Set(from.inferred);
      for (const [column] of sums) inferred.delete(mark("measures", column));
      const drops = sums.map(([column]) => lost("measures", verb, "distinct() collapses duplicate rows, invalidating additive aggregation.", column));
      return after(from, verb, { ...from.roles, measures: Object.freeze(measures.filter(([, measure]) => measure.kind !== "additive")) }, inferred, drops);
    }
    case "explode": {
      const replaced = node.as === node.column;
      const made = replaced
        ? carry(from, verb, (column) => (column === node.column ? undefined : column), (column) => `${quote(column)} is replaced by explode().`)
        : { out: { ...from.roles } as Out, inferred: new Set(from.inferred), drops: [] as RoleDrop[] };
      const out = made.out;
      const inferred = new Set(made.inferred);
      const drops: RoleDrop[] = [...made.drops];
      for (const key of IDENTIFY) {
        if (out[key] === undefined) continue;
        drops.push(lost(key, verb, "explode() duplicates input rows across array elements.", key === "tieBreakSeq" ? out.tieBreakSeq : undefined));
        delete out[key];
        inferred.delete(key);
      }
      const measures = out.measures ?? [];
      const sums = measures.filter(([, measure]) => measure.kind === "additive");
      if (sums.length) {
        for (const [column] of sums) {
          inferred.delete(mark("measures", column));
          drops.push(lost("measures", verb, "explode() duplicates input rows across array elements, invalidating additive aggregation.", column));
        }
        out.measures = Object.freeze(measures.filter(([, measure]) => measure.kind !== "additive"));
      }
      const pinned = new Set(from.pinned);
      if (replaced) pinned.delete(node.column);
      const boundedCols = new Set(from.boundedCols);
      boundedCols.delete(node.as);
      return after(from, verb, out, inferred, drops, from.bounded, from.folded, pinned, from.boundedRecorded, from.foldedRecorded, boundedCols);
    }
    case "unpivot": {
      const removed = new Set<string>([...node.columns, node.nameAs, node.valueAs]);
      const made = carry(
        from,
        verb,
        (column) => (removed.has(column) ? undefined : column),
        (column) => `${quote(column)} is unpivoted by unpivot().`,
      );
      const out = made.out;
      const inferred = new Set(made.inferred);
      const drops: RoleDrop[] = [...made.drops];
      for (const key of IDENTIFY) {
        if (out[key] === undefined) continue;
        drops.push(lost(key, verb, "unpivot() duplicates input rows across unpivoted columns.", key === "tieBreakSeq" ? out.tieBreakSeq : undefined));
        delete out[key];
        inferred.delete(key);
      }
      const measures = out.measures ?? [];
      const sums = measures.filter(([, measure]) => measure.kind === "additive");
      if (sums.length) {
        for (const [column] of sums) {
          inferred.delete(mark("measures", column));
          drops.push(lost("measures", verb, "unpivot() duplicates input rows across unpivoted columns, invalidating additive aggregation.", column));
        }
        out.measures = Object.freeze(measures.filter(([, measure]) => measure.kind !== "additive"));
      }
      const pinned = new Set([...from.pinned].filter((c) => !removed.has(c)));
      const boundedCols = new Set([...from.boundedCols].filter((c) => !removed.has(c)));
      return after(from, verb, out, inferred, drops, from.bounded, from.folded, pinned, from.boundedRecorded, from.foldedRecorded, boundedCols);
    }
    case "join":
    case "asofJoin":
      return join(node, from, inputs[1]!, verb, taken, once);
    case "union":
      return union(node, inputs, verb);
    case "annotate":
      return declare(from, node.roles, verb);
    case "sort": {
      const before = new Map(from.roles.measures ?? []);
      if (before.size) {
        const eventTimeDrop = from.roles.eventTime === undefined ? roleDropNote(from, ["eventTime"]) : undefined;
        for (const key of node.keys) {
          checkWindowRoles("sortBy", key.expr, before, from.roles.eventTime, from.pinned, eventTimeDrop);
        }
      }
      return { ...from, verb };
    }
    default:
      // `expect` keeps the rows it is given, and says nothing of a column.
      return { ...from, verb };
  }
}

/** Find the most recent upstream `RoleDrop` matching one of `roles` (and optional `column`) on `Facts` or a `RoleDrop[]` list (decision 0226). */
export function findRoleDrop(
  source: Facts | readonly RoleDrop[],
  roles: readonly (keyof Roles)[],
  column?: string,
): RoleDrop | undefined {
  const wanted = new Set<keyof Roles>(roles);
  if (Array.isArray(source)) {
    for (let i = source.length - 1; i >= 0; i--) {
      const drop = source[i]!;
      if (wanted.has(drop.role) && (column === undefined || drop.column === column)) return drop;
    }
    return undefined;
  }
  for (let at = (source as Facts).dropped; at; at = at.before) {
    for (let i = at.here.length - 1; i >= 0; i--) {
      const drop = at.here[i]!;
      if (wanted.has(drop.role) && (column === undefined || drop.column === column)) return drop;
    }
  }
  return undefined;
}

/** Human-readable upstream `RoleDrop` cause for `E-ROLE` and `E-ORDER` diagnostics (decision 0226). */
export function roleDropNote(
  source: Facts | readonly RoleDrop[],
  roles: readonly (keyof Roles)[],
  column?: string,
): string | undefined {
  const drop = findRoleDrop(source, roles, column);
  if (!drop) return undefined;
  const label = drop.role === "measures" ? "measure" : drop.role;
  const col = drop.column !== undefined ? ` ${quote(drop.column)}` : "";
  const reason = drop.reason.endsWith(".") ? drop.reason.slice(0, -1) : drop.reason;
  return `${label}${col} was dropped at verb ${drop.verb}: ${reason}`;
}

/** What `roles()` returns (contracts: `FrameRoles`): the roles, which of them rest on inference alone, and every drop on the way, oldest first. */
export function report(facts: Facts): FrameRoles {
  const { roles } = facts;
  const inferred = ORDER.filter((key) => (key === "measures" || key === "dimensions" || key === "identifiers" ? roles[key]?.every(([column]) => facts.inferred.has(mark(key, column))) : roles[key] !== undefined && facts.inferred.has(key)));
  const dropped: RoleDrop[] = [];
  for (let at = facts.dropped; at; at = at.before) for (let i = at.here.length - 1; i >= 0; i--) dropped.push(at.here[i]!);
  return Object.freeze({ roles, inferred: Object.freeze(inferred), dropped: Object.freeze(dropped.reverse()) });
}
