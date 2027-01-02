// Internal runtime helpers shared across official chdf packs (`qf`, `macro`, `futures`, `otel`, `analytics`, `genai`, `ops`).
// Zero side effects (`/* @__PURE__ */` on every module-level object); never imported by `src/index.ts`.

import type * as C from "../../spec/contracts.ts";
import type { AnyFrame, Expr, FixedDurationInput, Frame, FrameRoles, Measure, Roles, Schema, TBool, TFloat, TStr, TypeSpecs, ValidType } from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { fail } from "../errors.ts";
import { ascSpec, literal } from "../expr.ts";
import type { Col } from "../sql.ts";
import { t as tImpl, tzName, zoneOf, type RType } from "../types.ts";
import { fixedDuration } from "../value.ts";
import { checkNumericExpr, requireCol } from "./_cols.ts";
import type { PackDurationUnit, PackFloatExpr, PackNumInput } from "./_types.ts";

const t = tImpl as unknown as TypeSpecs;
const lit = literal as unknown as typeof C.lit;

/** `1 / sqrt(2)`, shared by `qf.normCdf` and `analytics.abTest`. */
export const INV_SQRT_2: number = 0.7071067811865475;

/** Nanoseconds in 24 hours (`86_400_000_000_000n`). */
export const DAY_NS: bigint = 86_400_000_000_000n;

/** Default OpenTelemetry error status strings matching collector exporters (`"Error"`) and protobuf enums (`"STATUS_CODE_ERROR"`). */
export const DEFAULT_ERROR_CODES: readonly string[] = /* @__PURE__ */ Object.freeze(["STATUS_CODE_ERROR", "Error"]);

/** Conversion multipliers from duration units (`ns`, `us`, `ms`, `s`) to milliseconds. */
export const DURATION_UNIT_TO_MS: Readonly<Record<PackDurationUnit, number>> = /* @__PURE__ */ Object.freeze({
  ns: 1e-6,
  us: 1e-3,
  ms: 1,
  s: 1000,
});

/** Validated quantile specification `{ q, label }`. */
export interface PackQuantileSpec {
  readonly q: number;
  readonly label: string;
}

/** Cast a numeric expression or finite JS number literal to a `Float64` core expression. */
export function asFloatExpr<R extends Expr<TFloat, boolean> = PackFloatExpr>(v: PackNumInput, label: string): R {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) fail("E-TYPE", `${label} must be a finite number, got ${String(v)}.`);
    return lit(v, t.Float64) as unknown as R;
  }
  if (!v || typeof v !== "object") fail("E-TYPE", `${label} must be a numeric expression or finite number.`);
  const anyEx = v as unknown as { cast(type: unknown): R };
  if (typeof anyEx.cast !== "function") fail("E-TYPE", `${label} must be a numeric expression or finite number.`);
  checkNumericExpr(v, label);
  return anyEx.cast(t.Float64);
}

/** Normalize an optional `string | readonly string[]` column option through `ident()`, returning `fallback` when omitted. */
export function byListOf(by: string | readonly string[] | undefined, fallback: readonly string[] = []): readonly string[] {
  if (by === undefined) return fallback;
  return Array.isArray(by) ? by.map(ident) : [ident(by as string)];
}

/** Read the known runtime column metadata on `frame` (returns `[]` for dynamic/untyped schemas). */
export function frameColsOf(frame: AnyFrame): readonly Col[] {
  return ((frame as unknown as { readonly cols?: readonly Col[] }).cols ?? []) as readonly Col[];
}

/** Whether `frame` statically declares a column named `name`. */
export function hasColNamed(frame: AnyFrame, name: string): boolean {
  return frameColsOf(frame).some((c) => c.name === name);
}

/** Validate an explicit optional column name, or auto-detect `fallback` if present on `frame`'s schema. */
export function optionalCol(
  frame: AnyFrame,
  explicit: string | undefined,
  fallback: string,
  opts: { readonly caller: string; readonly label: string; readonly numeric?: boolean },
): string | undefined {
  if (explicit !== undefined) {
    const colName = ident(explicit);
    requireCol(frame, colName, opts);
    return colName;
  }
  const cols = frameColsOf(frame);
  if (cols.some((c) => c.name === fallback)) {
    requireCol(frame, fallback, opts);
    return fallback;
  }
  return undefined;
}

/** Read semantic roles cleanly (returning `undefined` on `LocalFrame` where `.roles()` is absent). */
export function safeRoles(frame: AnyFrame): FrameRoles | undefined {
  const fn = (frame as unknown as { readonly roles?: () => FrameRoles }).roles;
  return typeof fn === "function" ? fn.call(frame) : undefined;
}

/** Attach semantic roles when supported (cleanly no-oping on `LocalFrame`). */
export function withOptionalRoles<S extends Schema>(frame: Frame<S>, roles: Partial<Roles>): Frame<S> {
  const fn = (frame as unknown as { withRoles?: (r: unknown) => Frame<S> }).withRoles;
  return typeof fn === "function" ? fn.call(frame, roles) : frame;
}

/** Return explicit `entityKeys` annotated on `frame` (excluding catalog-inferred defaults). */
export function nonInferredEntityKeys(frame: AnyFrame): readonly string[] | undefined {
  const r = safeRoles(frame);
  if (r && !r.inferred.includes("entityKeys") && r.roles.entityKeys && r.roles.entityKeys.length > 0) {
    return r.roles.entityKeys;
  }
  return undefined;
}

export { isFrameLike } from "./_cols.ts";

/** True when `v` is a plain JS options record (cross-realm safe, matching `src/takes.ts`). */
export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/** Resolve unified `on` time-column alias alongside a legacy option name (`time`, `asOf`, `date`, `createTimeCol`), rejecting both together. */
export function resolveTimeAlias(
  on: string | undefined,
  legacy: string | undefined,
  caller: string,
  legacyName: string,
): string | undefined {
  if (on !== undefined && legacy !== undefined) {
    fail("E-TYPE", `${caller}() accepts at most one of \`on\` or \`${legacyName}\`.`);
  }
  return on ?? legacy;
}

/** Resolve grouping/partition `by` keys: explicit `by` (preserving explicit `[]` as ungrouped) -> non-inferred `entityKeys` role -> `[]`, excluding `exclude`. */
export function resolveByRole(
  frame: AnyFrame,
  explicitBy: string | readonly string[] | undefined,
  exclude?: readonly string[],
): readonly string[] {
  const raw = explicitBy !== undefined ? byListOf(explicitBy) : (nonInferredEntityKeys(frame) ?? []);
  if (!exclude || exclude.length === 0) return raw;
  const skip = new Set(exclude);
  return raw.filter((c) => !skip.has(c));
}

/** Build window/shift `by` scope: omit `by` when `explicitBy === undefined` (so core inherits `entityKeys`), else pass `{ by }` (preserving explicit `by: []` as ungrouped). */
export function byScopeOf(explicitBy: string | readonly string[] | undefined): { readonly by?: readonly string[] } {
  return explicitBy === undefined ? {} : { by: byListOf(explicitBy) };
}

/** Resolve timestamp column: explicit option -> non-inferred `eventTime` role (or inferred if `fallback` absent) -> `fallback`. */
export function resolveTimeCol(frame: AnyFrame, explicit: string | undefined, fallback: string): string {
  if (explicit !== undefined) return ident(explicit);
  const r = safeRoles(frame);
  if (r?.roles.eventTime !== undefined && (!r.inferred.includes("eventTime") || !hasColNamed(frame, fallback))) {
    return r.roles.eventTime;
  }
  return fallback;
}

/** Resolve single-column entity/user/service key: explicit option -> non-inferred single `entityKeys` role -> `fallback`. */
export function resolveSingleEntityCol(frame: AnyFrame, explicit: string | undefined, fallback: string): string {
  if (explicit !== undefined) return ident(explicit);
  const r = safeRoles(frame);
  if (
    r?.roles.entityKeys &&
    r.roles.entityKeys.length === 1 &&
    (!r.inferred.includes("entityKeys") || !hasColNamed(frame, fallback))
  ) {
    return r.roles.entityKeys[0]!;
  }
  return fallback;
}

/** Deduplicate string column identifiers preserving first-seen order. */
export function dedupeCols(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of items) {
    if (!seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}

/** Invoke `.sortBy(...specs)` on dynamic pack frames. */
export function sortBySpecs<S extends Schema>(frame: Frame<S>, specs: readonly unknown[]): Frame<S> {
  if (specs.length === 0) return frame;
  return (frame as unknown as { sortBy(...s: unknown[]): Frame<S> }).sortBy(...specs);
}

/** Validate a `string | readonly string[]` column option through `ident()`, returning `[]` on `undefined`. */
export function strListOf(val: unknown, caller: string, field: string): readonly string[] {
  if (val === undefined) return [];
  if (typeof val === "string") return [ident(val)];
  if (Array.isArray(val)) {
    const out: string[] = [];
    for (const item of val) {
      if (typeof item !== "string") {
        fail("E-TYPE", `${caller}({ ${field} }) entries must be column name strings, got ${item === null ? "null" : typeof item}.`);
      }
      out.push(ident(item));
    }
    return out;
  }
  return fail("E-TYPE", `${caller}({ ${field} }) must be a column name string or array of strings, got ${val === null ? "null" : typeof val}.`);
}

/** Validate a non-empty `readonly string[]` option (lowercased), returning `fallback` on `undefined`. */
export function strArrayOf(val: unknown, fallback: readonly string[], caller: string, field: string): readonly string[] {
  if (val === undefined) return fallback;
  if (!Array.isArray(val) || val.length === 0) {
    fail("E-TYPE", `${caller}({ ${field} }) must be a non-empty array of strings.`);
  }
  const out: string[] = [];
  for (const item of val) {
    if (typeof item !== "string" || item.length === 0) {
      fail("E-TYPE", `${caller}({ ${field} }) entries must be non-empty strings.`);
    }
    out.push(item.toLowerCase());
  }
  return out;
}

/** Validate a non-empty `string | readonly string[]` value list (deduplicated preserving order), returning `fallback` on `undefined`. */
export function requireStringList(
  val: unknown,
  fallback: readonly string[],
  caller: string,
  field: string,
): readonly string[] {
  if (val === undefined) return fallback;
  if (typeof val === "string") {
    if (!val.length) fail("E-TYPE", `${caller}({ ${field} }) must be a non-empty string.`);
    return [val];
  }
  if (Array.isArray(val)) {
    if (val.length === 0) fail("E-TYPE", `${caller}({ ${field} }) must be a non-empty array of strings.`);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of val) {
      if (typeof item !== "string" || !item.length) {
        fail("E-TYPE", `${caller}({ ${field} }) entries must be non-empty strings.`);
      }
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  }
  return fail("E-TYPE", `${caller}({ ${field} }) must be a non-empty string or non-empty array of strings.`);
}

/** Validate `errorCode` option (`string | readonly string[]`), defaulting to `["STATUS_CODE_ERROR", "Error"]`. */
export function requireErrorCode(val: unknown, caller: string): readonly string[] {
  return requireStringList(val, DEFAULT_ERROR_CODES, caller, "errorCode");
}

/** Build equality or `isIn` predicate matching any error status code in `codes`. */
export function errorPred(col: Expr<TStr<string, string>, boolean>, codes: readonly string[]): Expr<TBool, boolean> {
  return codes.length === 1 ? col.eq(codes[0]!) : col.isIn(codes);
}

/** Return conversion multiplier from `unit ?? fallback` to milliseconds, rejecting invalid units. */
export function unitScale(unit: PackDurationUnit | undefined, fallback: PackDurationUnit, label: string): number {
  const u = unit ?? fallback;
  const scale = DURATION_UNIT_TO_MS[u];
  if (scale === undefined) fail("E-TYPE", `${label} unit must be "ns", "us", "ms", or "s", got ${JSON.stringify(u)}.`);
  return scale;
}

/** Convert a numeric duration column expression to milliseconds (`Float64`). */
export function scaledMsExpr(
  col: { cast(type: unknown): Expr<TFloat, boolean> },
  unit: PackDurationUnit | undefined,
  fallback: PackDurationUnit,
  label: string,
): Expr<TFloat, boolean> {
  const scale = unitScale(unit, fallback, label);
  const f = col.cast(t.Float64);
  return scale === 1 ? f : (f.mul(scale) as unknown as Expr<TFloat, boolean>);
}

/** Validate an optional boolean option (`undefined` -> `fallback`). */
export function requireBool(val: unknown, fallback: boolean, caller: string, field: string): boolean {
  if (val === undefined) return fallback;
  if (typeof val !== "boolean") {
    fail("E-TYPE", `${caller}({ ${field} }) must be a boolean, got ${val === null ? "null" : typeof val}.`);
  }
  return val;
}

/** Validate an optional non-empty string option (`undefined` preserved). */
export function requireOptionalString(val: unknown, caller: string, field: string): string | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "string" || !val.length) {
    fail("E-TYPE", `${caller}({ ${field} }) must be a non-empty string, got ${String(val)}.`);
  }
  return val;
}

/** Validate an optional positive safe-integer option (`>= 1`). */
export function requirePositiveInt(val: unknown, caller: string, field: string): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 1) {
    fail("E-TYPE", `${caller}({ ${field} }) must be a positive integer >= 1, got ${String(val)}.`);
  }
  return val;
}

/** Validate a finite non-negative number option (`>= 0`). */
export function requireNonNegNumber(val: unknown, caller: string, field: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    fail("E-TYPE", `${caller}({ ${field} }) must be a finite number >= 0, got ${String(val)}.`);
  }
  return val;
}

/** Validate optional non-empty IANA time zone string. */
export function requireTz(val: unknown, caller: string): string | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "string" || !val.trim()) {
    fail("E-TYPE", `${caller}({ tz }) must be a non-empty IANA time zone string, got ${String(val)}.`);
  }
  return tzName(val);
}

/** Validate that `colName` exists on `frame` and has a temporal dtype (`Date`, `Date32`, `DateTime`, `DateTime64`, or unresolved `any`). */
export function requireTemporalCol(frame: AnyFrame, colName: string, caller: string, label: string): RType | undefined {
  const col = requireCol(frame, colName, { caller, label });
  if (col && col.rt.kind !== "time" && col.rt.kind !== "date" && col.rt.kind !== "any") {
    fail(
      "E-TYPE",
      `${caller}({ ${label}: ${JSON.stringify(colName)} }) requires a Date, DateTime, or DateTime64 column, got ${col.rt.text || col.rt.kind}.`,
    );
  }
  return col?.rt;
}

/** Bucket a temporal column expression with UTC fallback for unzoned sub-second/second DateTimes when stepping `>= 1d`. */
export function floorExpr(
  colExpr: Expr<ValidType, boolean>,
  every: FixedDurationInput,
  durNs: bigint,
  colRt: RType | undefined,
  tz: string | undefined,
): Expr<ValidType, boolean> {
  if (colRt?.kind === "date") {
    if (durNs === DAY_NS) return colExpr;
    return (colExpr as unknown as { dt: { floor(e: FixedDurationInput): Expr<ValidType, boolean> } }).dt.floor(every);
  }
  const resolvedTz =
    tz ?? (colRt?.kind === "time" && durNs >= DAY_NS && zoneOf(colRt) === undefined ? "UTC" : undefined);
  const dtAcc = (colExpr as unknown as {
    dt: { floor(e: FixedDurationInput, o?: { readonly tz?: string }): Expr<ValidType, boolean> };
  }).dt;
  return resolvedTz !== undefined ? dtAcc.floor(every, { tz: resolvedTz }) : dtAcc.floor(every);
}

/** Construct an additive `Measure` role entry. */
export function additiveRole(extra?: { readonly currency?: string; readonly currencyColumn?: string; readonly unit?: string }): Measure {
  return Object.freeze({
    kind: "additive" as const,
    ...(extra?.currency ? { currency: extra.currency } : {}),
    ...(extra?.currencyColumn ? { currencyColumn: extra.currencyColumn } : {}),
    ...(extra?.unit ? { unit: extra.unit } : {}),
  });
}

/** Construct a non-additive `Measure` role entry preventing unsafe re-aggregation. */
export function nonAdditiveRole(reason: string, unit?: string): Measure {
  return Object.freeze({
    kind: "nonAdditive" as const,
    reason,
    ...(unit ? { unit } : {}),
  });
}

/** Construct a ratio `Measure` role entry tracking `numerator / denominator`. */
export function ratioRole(numerator: string, denominator: string): Measure {
  return Object.freeze({
    kind: "ratio" as const,
    numerator,
    denominator,
  });
}

/** Format a `[0, 1]` quantile level to its column label (`0.95` -> `"p95"`, `"p95_ms"` with `suffix = "_ms"`). */
export function formatPctLabel(q: number, suffix = ""): string {
  const pct = Math.round(q * 1e6) / 1e4;
  return `p${String(pct).replace(".", "_")}${suffix}`;
}

/** Validate `quantiles` array (`[0, 1]`, non-empty, unique formatted column labels) and resolve defaults. */
export function resolveQuantileSpecs(
  rawQuantiles: unknown,
  defaultQs: readonly number[],
  caller: string,
  suffix = "",
): readonly PackQuantileSpec[] {
  const qs = rawQuantiles === undefined ? defaultQs : rawQuantiles;
  if (!Array.isArray(qs) || qs.length === 0) {
    fail("E-TYPE", `${caller}({ quantiles }) must be a non-empty array of numbers in [0, 1].`);
  }
  const seen = new Set<string>();
  const out: PackQuantileSpec[] = [];
  for (const q of qs) {
    if (typeof q !== "number" || !Number.isFinite(q) || q < 0 || q > 1) {
      fail("E-TYPE", `${caller}({ quantiles }) entries must be finite numbers in [0, 1], got ${String(q)}.`);
    }
    const label = formatPctLabel(q, suffix);
    if (seen.has(label)) {
      fail("E-TYPE", `${caller}({ quantiles }) produced duplicate quantile ${JSON.stringify(label)}.`);
    }
    seen.add(label);
    out.push({ q, label });
  }
  return out;
}

/** Validate an optional positive `FixedDurationInput` window option (`undefined` preserved). */
export function requirePositiveWindow(val: unknown, caller: string): FixedDurationInput | undefined {
  if (val === undefined) return undefined;
  const dur = fixedDuration(val as FixedDurationInput);
  if (BigInt(dur.ns) <= 0n) {
    fail("E-TYPE", `${caller}({ window }) must be a positive duration.`);
  }
  return val as FixedDurationInput;
}

/** Build equality or `isIn` predicate matching any error status code in `codes` on row `r[colName]`. */
export function errorStatusPred(
  r: Readonly<Record<string, unknown>>,
  colName: string,
  codes: readonly string[],
): Expr<TBool, boolean> {
  const col = (r[colName] as { cast(type: unknown): Expr<TStr, boolean> }).cast(t.String);
  return errorPred(col, codes);
}

/** Validate `quantiles` + `approx` boolean options together (emitting `{ quantiles, approx }`). */
export function resolveApproxQuantiles(
  rawQuantiles: unknown,
  rawApprox: unknown,
  defaultQs: readonly number[],
  caller: string,
  suffix = "",
): { readonly quantiles: readonly PackQuantileSpec[]; readonly approx: boolean } {
  const approx = requireBool(rawApprox, false, caller, "approx");
  return { quantiles: resolveQuantileSpecs(rawQuantiles, defaultQs, caller, suffix), approx };
}

/** Retract a `nonAdditive` measure role on `col` via `{ kind: "none" }` when a pack explicitly summarizes per-row observations. */
export function retractNonAdditiveMeasure<S extends Schema>(frame: Frame<S>, col: string): Frame<S> {
  const m = safeRoles(frame)?.roles.measures?.find(([c]) => c === col)?.[1];
  if (m?.kind !== "nonAdditive") return frame;
  return withOptionalRoles(frame, {
    measures: Object.freeze([Object.freeze([col, Object.freeze({ kind: "none" as const })] as const)]),
  });
}

/** Compute calendar month-end or quarter-end `Date`/`Date32` expression using `#510` primitives (`lastDayOfMonth`, `startOfQuarter`, `addMonths`). */
export function periodEndDateExpr(
  colExpr: Expr<ValidType, boolean>,
  period: "month" | "quarter",
  colRt: RType | undefined,
  tz: string | undefined,
): Expr<C.TDate, boolean> {
  const isTime = colRt?.kind === "time";
  const resolvedTz = isTime ? (tz ?? (zoneOf(colRt) === undefined ? "UTC" : undefined)) : undefined;
  const ex = colExpr as unknown as {
    lastDayOfMonth(o?: { readonly tz?: string }): Expr<C.TDate, boolean>;
    startOfQuarter(o?: { readonly tz?: string }): Expr<C.TDate, boolean> & {
      addMonths(n: number): { lastDayOfMonth(): Expr<C.TDate, boolean> };
    };
  };
  if (period === "month") {
    return isTime && resolvedTz !== undefined ? ex.lastDayOfMonth({ tz: resolvedTz }) : ex.lastDayOfMonth();
  }
  const qStart = isTime && resolvedTz !== undefined ? ex.startOfQuarter({ tz: resolvedTz }) : ex.startOfQuarter();
  return qStart.addMonths(2).lastDayOfMonth();
}

/** Predicate true when `colExpr` falls on the exact calendar period-end date (`"month"` or `"quarter"`) using `#510` primitives. */
export function isPeriodEndExpr(
  colExpr: Expr<ValidType, boolean>,
  period: "month" | "quarter",
  colRt: RType | undefined,
  tz: string | undefined,
): Expr<TBool, boolean> {
  const isTime = colRt?.kind === "time";
  const resolvedTz = isTime ? (tz ?? (zoneOf(colRt) === undefined ? "UTC" : undefined)) : undefined;
  const ex = colExpr as unknown as {
    isEndOfMonth(o?: { readonly tz?: string }): Expr<TBool, boolean>;
    lastDayOfMonth(o?: { readonly tz?: string }): Expr<C.TDate, boolean>;
    startOfQuarter(o?: { readonly tz?: string }): Expr<C.TDate, boolean> & {
      addMonths(n: number): { lastDayOfMonth(): Expr<C.TDate, boolean> };
    };
  };
  const eom = isTime && resolvedTz !== undefined ? ex.isEndOfMonth({ tz: resolvedTz }) : ex.isEndOfMonth();
  if (period === "month") return eom;
  const monthEnd = isTime && resolvedTz !== undefined ? ex.lastDayOfMonth({ tz: resolvedTz }) : ex.lastDayOfMonth();
  const qtrEnd = (isTime && resolvedTz !== undefined ? ex.startOfQuarter({ tz: resolvedTz }) : ex.startOfQuarter())
    .addMonths(2)
    .lastDayOfMonth();
  return eom.and(monthEnd.eq(qtrEnd as never));
}

/**
 * Resolve primary time/order column plus optional `roles.tieBreakSeq` tie-breaker.
 * Leaves explicit `orderBy` untouched; when omitted, appends `tieBreakSeq` when distinct from `primary`.
 */
export function resolveOrderSpec(
  frame: AnyFrame,
  primary: string,
  explicitOrderBy?: readonly unknown[],
): readonly string[] {
  if (explicitOrderBy && explicitOrderBy.length > 0) return [];
  const tieBreak = safeRoles(frame)?.roles.tieBreakSeq;
  return tieBreak !== undefined && tieBreak !== primary ? [primary, tieBreak] : [primary];
}

function sortItemCol(item: unknown): string | undefined {
  if (typeof item === "string") return item;
  if (item && typeof item === "object" && "by" in item && typeof (item as { readonly by: unknown }).by === "string") {
    return (item as { readonly by: string }).by;
  }
  return undefined;
}

/** Reject passing both `on` and `orderBy` simultaneously (`E-TYPE`), matching `ts` and `futures`. */
export function assertNoOnAndOrderBy(caller: string, on: unknown, orderBy: unknown): void {
  if (on !== undefined && orderBy !== undefined) {
    fail("E-TYPE", `${caller}() accepts at most one of \`on\` or \`orderBy\`, not both.`);
  }
}

/**
 * Resolve pack `orderBy` / `on` ordering while honoring `roles.tieBreakSeq` with zero top-level side effects.
 * Rejects passing both `on` and `orderBy` simultaneously (`E-TYPE`).
 * Appends `asc(tieBreakSeq)` to single-key explicit `orderBy` or `on`/`fallbackPrimary` when distinct; leaves multi-key arrays untouched.
 */
export function resolvePackOrder(
  frame: AnyFrame,
  explicitOrderBy: unknown,
  explicitOn?: string,
  fallbackPrimary?: string,
  caller?: string,
): C.OrderSpec | undefined {
  if (explicitOn !== undefined && explicitOrderBy !== undefined) {
    fail("E-TYPE", `${caller ?? "pack transform"}() accepts at most one of \`on\` or \`orderBy\`, not both.`);
  }
  const tieBreak = safeRoles(frame)?.roles.tieBreakSeq;
  if (explicitOrderBy !== undefined) {
    if (tieBreak === undefined) return explicitOrderBy as C.OrderSpec;
    if (Array.isArray(explicitOrderBy)) {
      if (explicitOrderBy.length === 1) {
        const c = sortItemCol(explicitOrderBy[0]);
        if (c !== undefined && c !== tieBreak) return [...explicitOrderBy, ascSpec(tieBreak)] as C.OrderSpec;
      }
      return explicitOrderBy as C.OrderSpec;
    }
    const c = sortItemCol(explicitOrderBy);
    return (c !== undefined && c !== tieBreak ? [explicitOrderBy, ascSpec(tieBreak)] : explicitOrderBy) as C.OrderSpec;
  }
  const primary = explicitOn !== undefined ? ident(explicitOn) : fallbackPrimary;
  if (primary === undefined) return undefined;
  return (tieBreak !== undefined && tieBreak !== primary ? [ascSpec(primary), ascSpec(tieBreak)] : [ascSpec(primary)]) as C.OrderSpec;
}
