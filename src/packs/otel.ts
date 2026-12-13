// OpenTelemetry pack (`@chdf/chdf/packs/otel`, §3.2, §5.6; #49, decision 0114).
//
// Pure functions expanding eagerly to core chdf Expr, Agg, Roles, and Frame nodes over
// standard ClickHouse OpenTelemetry schemas (`otel_traces`, `otel_logs`):
// - Role presets & duration normalization (`traceRoles`, `logRoles`, `withDurationMs`)
// - Span filters (`rootSpans`, `errorSpans`, `slowSpans`)
// - RED metrics (`redMetrics`: rate/rps, error count/rate, avg/p50/p95/p99 latency in ms)
// - SLO & Apdex analytics (`apdex`, `sloSummary`)
// - Distributed trace & service call graph (`traceSummary`, `serviceDependencies`)
// - Log analytics & trace-log correlation (`logSummary`, `correlateLogs`)
//
// Zero runtime dependencies, zero prototype patching, zero custom IR nodes, zero `fn.*` escape hatches:
// every plan produced by `@chdf/chdf/packs/otel` round-trips through `loadPlan(..., { mode: "safe" })`.

import type * as C from "../../spec/contracts.ts";
import type {
  Agg,
  AnyFrame,
  DynamicSchema,
  Expr,
  FixedDurationInput,
  Frame,
  FrameFn,
  FrameRoles,
  Measure,
  Roles,
  Schema,
  ScopedRoles,
  TBool,
  TFloat,
  TInt,
  TStr,
  TypeSpecs,
} from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { fail } from "../errors.ts";
import { ascSpec, count as countImpl, descSpec, literal, ranking, when as whenImpl } from "../expr.ts";
import type { Col } from "../sql.ts";
import { takes } from "../takes.ts";
import { t as tImpl } from "../types.ts";
import { fixedDuration } from "../value.ts";
import { checkNumericExpr, requireCol, requireFrame } from "./_cols.ts";
import type { PackNumExpr, PackStrExpr } from "./_types.ts";

const t = tImpl as unknown as TypeSpecs;
const count = countImpl as unknown as typeof C.count;
const lit = literal as unknown as typeof C.lit;
const when = whenImpl as unknown as typeof C.when;
const asc = ascSpec as unknown as typeof C.asc;
const desc = descSpec as unknown as typeof C.desc;
const rowNumber = (options?: unknown) => ranking("rowNumber", options);

export type OtelDurationUnit = "ns" | "us" | "ms" | "s";
export type OtelNumExpr = PackNumExpr;

export interface OtelTraceColumns {
  readonly time?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly service?: string;
  readonly spanName?: string;
  readonly duration?: string;
  readonly durationUnit?: OtelDurationUnit;
  readonly status?: string;
  readonly errorCode?: string | readonly string[];
}

export interface OtelLogColumns {
  readonly time?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly service?: string;
  readonly severityText?: string;
  readonly severityNumber?: string;
}

export interface WithDurationMsOptions {
  readonly duration?: string;
  readonly unit?: OtelDurationUnit;
  readonly as?: string;
}

export interface RootSpansOptions {
  readonly parentSpanId?: string;
}

export interface ErrorSpansOptions {
  readonly status?: string;
  readonly errorCode?: string | readonly string[];
}

export interface SlowSpansOptions extends OtelTraceColumns {
  /** Minimum span duration in milliseconds. */
  readonly thresholdMs: number;
  /** Optional global row cap after descending duration sort. */
  readonly limit?: number;
  /** Optional top-K cap per service (uses deterministic `rowNumber` tie-broken by `spanId`). */
  readonly perService?: number;
}

export interface RedMetricsOptions extends OtelTraceColumns {
  /** Time bucket width (default `"1m"`). */
  readonly every?: FixedDurationInput;
  /** Time zone for calendar/sub-day bucketing when needed. */
  readonly tz?: string;
  /** Output bucket column name (default `"bucket"`). */
  readonly bucketAs?: string;
  /** Grouping columns alongside the time bucket (default `["ServiceName"]`). */
  readonly by?: string | readonly string[];
  /**
   * Filter by OpenTelemetry `SpanKind` before computing RED metrics.
   * Defaults to entry spans (`["SPAN_KIND_SERVER", "Server", "SPAN_KIND_CONSUMER", "Consumer"]`)
   * when `SpanKind` exists on the input schema; skipped when absent; pass `"all"` to disable filtering.
   */
  readonly spanKind?: string | readonly string[] | "all";
  /** Custom `SpanKind` column name (default `"SpanKind"`). */
  readonly spanKindCol?: string;
  /** Latency quantiles in `[0, 1]` to compute (default `[0.5, 0.95, 0.99]`). */
  readonly quantiles?: readonly number[];
  /** When `true`, uses ClickHouse approximate quantiles (`quantileTDigest` / `quantile(..., { approx: true })`). */
  readonly approx?: boolean;
}

export interface ApdexOptions {
  /** Span duration expression (in `unit`, default `"ns"`). */
  readonly duration: OtelNumExpr;
  /** Satisfied threshold in milliseconds (`T`). Tolerated is `(T, 4*T]`. */
  readonly targetMs: number;
  /** Unit of `duration` expression (default `"ns"`). */
  readonly unit?: OtelDurationUnit;
  /** Optional status expression; rows matching `errorCode` (default `["STATUS_CODE_ERROR", "Error"]`) count as frustrated. */
  readonly status?: PackStrExpr;
  /** Error status code value(s) (default `["STATUS_CODE_ERROR", "Error"]`). */
  readonly errorCode?: string | readonly string[];
}

export interface SloSummaryOptions extends OtelTraceColumns {
  /** Grouping columns (default `["ServiceName"]`). Pass `[]` for a whole-table summary. */
  readonly by?: string | readonly string[];
  /** Target SLO ratio in `(0, 1)`, e.g. `0.999` for 99.9% (default `0.99`). */
  readonly objective?: number;
  /** Optional maximum latency in milliseconds for a span to count as a good event. */
  readonly maxLatencyMs?: number;
  /**
   * Filter by OpenTelemetry `SpanKind` before computing SLO compliance.
   * Defaults to entry spans (`["SPAN_KIND_SERVER", "Server", "SPAN_KIND_CONSUMER", "Consumer"]`)
   * when `SpanKind` exists on the input schema; skipped when absent; pass `"all"` to disable filtering.
   */
  readonly spanKind?: string | readonly string[] | "all";
  /** Custom `SpanKind` column name (default `"SpanKind"`). */
  readonly spanKindCol?: string;
  /** Optional latency quantiles in `[0, 1]` (e.g. `[0.95, 0.99]`) to emit alongside SLO metrics. */
  readonly quantiles?: readonly number[];
  /** When `true`, uses ClickHouse approximate quantiles (`quantile(..., { approx: true })`). Defaults `quantiles` to `[0.95, 0.99]` if omitted. */
  readonly approx?: boolean;
}

export interface TraceSummaryOptions extends OtelTraceColumns {}

export interface ServiceDependenciesOptions extends OtelTraceColumns {
  /** Include self-calls where `caller == callee` (default `false`). */
  readonly includeSelfCalls?: boolean;
  /** Latency quantiles in `[0, 1]` to compute (default `[0.95]`). */
  readonly quantiles?: readonly number[];
  /** When `true`, uses ClickHouse approximate quantiles (`quantile(..., { approx: true })`). */
  readonly approx?: boolean;
}

export interface LogSummaryOptions extends OtelLogColumns {
  /** Time bucket width (default `"1m"`). */
  readonly every?: FixedDurationInput;
  /** Time zone for bucketing when needed. */
  readonly tz?: string;
  /** Output bucket column name (default `"bucket"`). */
  readonly bucketAs?: string;
  /** Grouping columns alongside the time bucket (default `["ServiceName"]`). */
  readonly by?: string | readonly string[];
}

export interface CorrelateLogsOptions {
  /** Join on `(TraceId, SpanId)` instead of `TraceId` alone (default `false`). */
  readonly bySpan?: boolean;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly severityNumber?: string;
  readonly severityText?: string;
  readonly logTraceId?: string;
  readonly logSpanId?: string;
}

export interface OtelNamespace {
  readonly traceRoles: typeof traceRoles;
  readonly logRoles: typeof logRoles;
  readonly withDurationMs: typeof withDurationMs;
  readonly rootSpans: typeof rootSpans;
  readonly errorSpans: typeof errorSpans;
  readonly slowSpans: typeof slowSpans;
  readonly redMetrics: typeof redMetrics;
  readonly apdex: typeof apdex;
  readonly sloSummary: typeof sloSummary;
  readonly traceSummary: typeof traceSummary;
  readonly serviceDependencies: typeof serviceDependencies;
  readonly logSummary: typeof logSummary;
  readonly correlateLogs: typeof correlateLogs;
}

const UNIT_TO_MS_SCALE: Readonly<Record<OtelDurationUnit, number>> = /* @__PURE__ */ Object.freeze({
  ns: 1e-6,
  us: 1e-3,
  ms: 1,
  s: 1e3,
});

const DEFAULT_ERROR_CODES: readonly string[] = /* @__PURE__ */ Object.freeze(["STATUS_CODE_ERROR", "Error"]);
const DEFAULT_ENTRY_SPAN_KINDS: readonly string[] = /* @__PURE__ */ Object.freeze([
  "SPAN_KIND_SERVER",
  "Server",
  "SPAN_KIND_CONSUMER",
  "Consumer",
]);

function unitScale(unit: OtelDurationUnit | undefined, label: string): number {
  const u = unit ?? "ns";
  const scale = UNIT_TO_MS_SCALE[u];
  if (scale === undefined) fail("E-TYPE", `${label} unit must be "ns", "us", "ms", or "s", got ${JSON.stringify(u)}.`);
  return scale;
}

function durationMsExpr(col: { cast(type: unknown): Expr<TFloat, boolean> }, unit: OtelDurationUnit | undefined, label: string): Expr<TFloat, boolean> {
  const scale = unitScale(unit, label);
  const f = col.cast(t.Float64);
  return scale === 1 ? f : (f.mul(scale) as unknown as Expr<TFloat, boolean>);
}

function byListOf(by: string | readonly string[] | undefined, fallback: readonly string[]): readonly string[] {
  if (by === undefined) return fallback;
  return Array.isArray(by) ? by.map(ident) : [ident(by as string)];
}

const TRACE_COLS = "time traceId spanId parentSpanId service spanName duration durationUnit status errorCode";
const LOG_COLS = "time traceId spanId service severityText severityNumber";

function frameColsOf(frame: AnyFrame): readonly Col[] {
  return ((frame as unknown as { readonly cols?: readonly Col[] }).cols ?? []);
}

function hasColNamed(frame: AnyFrame, name: string): boolean {
  return frameColsOf(frame).some((c) => c.name === name);
}

function safeRoles(frame: AnyFrame): FrameRoles | undefined {
  const fn = (frame as unknown as { readonly roles?: () => FrameRoles }).roles;
  return typeof fn === "function" ? fn.call(frame) : undefined;
}

function resolveTimeCol(frame: AnyFrame, explicit: string | undefined, fallback: string): string {
  if (explicit !== undefined) return ident(explicit);
  const r = safeRoles(frame);
  if (r?.roles.eventTime !== undefined && (!r.inferred.includes("eventTime") || !hasColNamed(frame, fallback))) {
    return r.roles.eventTime;
  }
  return fallback;
}

function nonInferredEntityKeys(frame: AnyFrame): readonly string[] | undefined {
  const r = safeRoles(frame);
  if (!r?.roles.entityKeys?.length) return undefined;
  if (r.inferred.includes("entityKeys")) return undefined;
  return r.roles.entityKeys;
}

function resolveTraceEntityCols(
  frame: AnyFrame,
  explicitTraceId: string | undefined,
  explicitSpanId: string | undefined,
): { readonly traceIdCol: string; readonly spanIdCol: string } {
  const keys = nonInferredEntityKeys(frame);
  const traceIdCol = explicitTraceId !== undefined ? ident(explicitTraceId) : (keys?.[0] ?? "TraceId");
  const spanIdCol =
    explicitSpanId !== undefined ? ident(explicitSpanId) : (keys && keys.length >= 2 ? keys[1]! : "SpanId");
  return { traceIdCol, spanIdCol };
}

function resolveServiceCol(frame: AnyFrame, explicit: string | undefined, fallback: string): string {
  if (explicit !== undefined) return ident(explicit);
  const keys = nonInferredEntityKeys(frame);
  if (keys && keys.length === 1) return keys[0]!;
  return fallback;
}

function additiveRole(extra?: { readonly unit?: string }): Measure {
  return Object.freeze({
    kind: "additive" as const,
    ...(extra?.unit ? { unit: extra.unit } : {}),
  });
}

function nonAdditiveRole(reason: string, unit?: string): Measure {
  return Object.freeze({
    kind: "nonAdditive" as const,
    ...(unit ? { unit } : {}),
    reason,
  });
}

function ratioRole(numerator: string, denominator: string): Measure {
  return Object.freeze({
    kind: "ratio" as const,
    numerator,
    denominator,
  });
}

function withOptionalRoles(frame: Frame<DynamicSchema>, roles: Partial<Roles>): Frame<DynamicSchema> {
  const fn = (frame as unknown as { withRoles?: (r: unknown) => Frame<DynamicSchema> }).withRoles;
  return typeof fn === "function" ? fn.call(frame, roles).untyped() : frame;
}

function requireBool(val: unknown, fallback: boolean, caller: string, field: string): boolean {
  if (val === undefined) return fallback;
  if (typeof val !== "boolean") fail("E-TYPE", `${caller}({ ${field} }) must be a boolean, got ${String(val)}.`);
  return val;
}

function requireStringList(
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
  fail("E-TYPE", `${caller}({ ${field} }) must be a string or non-empty array of strings.`);
}

function requireErrorCode(val: unknown, caller: string): readonly string[] {
  return requireStringList(val, DEFAULT_ERROR_CODES, caller, "errorCode");
}

function resolveSpanKinds(val: unknown, caller: string): readonly string[] | "all" {
  if (val === "all") return "all";
  return requireStringList(val, DEFAULT_ENTRY_SPAN_KINDS, caller, "spanKind");
}

interface QuantileCol {
  readonly q: number;
  readonly name: string;
}

function formatQuantileName(q: number): string {
  const pct = Math.round(q * 1e6) / 1e4;
  return `p${String(pct).replace(".", "_")}_ms`;
}

function resolveQuantiles(
  rawQuantiles: unknown,
  rawApprox: unknown,
  defaultQs: readonly number[],
  caller: string,
): { readonly quantiles: readonly QuantileCol[]; readonly approx: boolean } {
  const approx = requireBool(rawApprox, false, caller, "approx");
  const qs = rawQuantiles === undefined ? defaultQs : rawQuantiles;
  if (!Array.isArray(qs) || qs.length === 0) {
    fail("E-TYPE", `${caller}({ quantiles }) must be a non-empty array of numbers in [0, 1].`);
  }
  const seen = new Set<string>();
  const out: QuantileCol[] = [];
  for (const q of qs) {
    if (typeof q !== "number" || !Number.isFinite(q) || q < 0 || q > 1) {
      fail("E-TYPE", `${caller}({ quantiles }) entries must be finite numbers in [0, 1], got ${String(q)}.`);
    }
    const name = formatQuantileName(q);
    if (seen.has(name)) {
      fail("E-TYPE", `${caller}({ quantiles }) produced duplicate output column ${JSON.stringify(name)}.`);
    }
    seen.add(name);
    out.push({ q, name });
  }
  return { quantiles: out, approx };
}

function errorPred(
  r: Readonly<Record<string, unknown>>,
  statusCol: string,
  errorCodes: readonly string[],
): Expr<TBool, boolean> {
  const col = (r[statusCol] as {
    cast(type: unknown): { eq(v: string): Expr<TBool, boolean>; isIn(v: readonly string[]): Expr<TBool, boolean> };
  }).cast(t.String);
  return errorCodes.length === 1 ? col.eq(errorCodes[0]!) : col.isIn([...errorCodes]);
}

function notErrorPred(
  r: Readonly<Record<string, unknown>>,
  statusCol: string,
  errorCodes: readonly string[],
): Expr<TBool, boolean> {
  const col = (r[statusCol] as { cast(type: unknown): { ne(v: string): Expr<TBool, boolean> } }).cast(t.String);
  let pred = col.ne(errorCodes[0]!);
  for (let i = 1; i < errorCodes.length; i++) pred = pred.and(col.ne(errorCodes[i]!));
  return pred;
}

function spanKindPred(
  r: Readonly<Record<string, unknown>>,
  spanKindCol: string,
  kinds: readonly string[],
): Expr<TBool, boolean> {
  const col = (r[spanKindCol] as {
    cast(type: unknown): { eq(v: string): Expr<TBool, boolean>; isIn(v: readonly string[]): Expr<TBool, boolean> };
  }).cast(t.String);
  return kinds.length === 1 ? col.eq(kinds[0]!) : col.isIn([...kinds]);
}

function filterSpanKindsIfPresent<S extends Schema>(
  raw: Frame<S>,
  spanKinds: readonly string[] | "all",
  explicitKindCol: string | undefined,
  explicitSpanKind: unknown,
  caller: string,
): Frame<DynamicSchema> {
  const u = raw.untyped();
  if (spanKinds === "all") return u;
  const kindCol = explicitKindCol ?? "SpanKind";
  if (explicitKindCol !== undefined) {
    requireCol(raw, kindCol, { caller, label: "spanKindCol" });
    return u.filter((r) => spanKindPred(r as unknown as Readonly<Record<string, unknown>>, kindCol, spanKinds)).untyped();
  }
  const cols = frameColsOf(raw);
  if (cols.some((c) => c.name === kindCol)) {
    return u.filter((r) => spanKindPred(r as unknown as Readonly<Record<string, unknown>>, kindCol, spanKinds)).untyped();
  }
  if (explicitSpanKind !== undefined) {
    if (cols.length > 0) requireCol(raw, kindCol, { caller, label: "spanKind" });
    return u.filter((r) => spanKindPred(r as unknown as Readonly<Record<string, unknown>>, kindCol, spanKinds)).untyped();
  }
  return u;
}

// ---------------------------------------------------------------------------
// 1. Roles & duration normalization
// ---------------------------------------------------------------------------

/** Standard OpenTelemetry trace table role overlay (`eventTime`, unique `(TraceId, SpanId)` `entityKeys`, non-additive `Duration`). */
export const traceRoles: (opts?: OtelTraceColumns) => ScopedRoles<never> = /* @__PURE__ */ takes(
  "otel.traceRoles",
  `1 ${TRACE_COLS}`,
  (opts: OtelTraceColumns = {}): ScopedRoles<never> => {
    const timeCol = ident(opts.time ?? "Timestamp");
    const traceIdCol = ident(opts.traceId ?? "TraceId");
    const spanIdCol = ident(opts.spanId ?? "SpanId");
    const durationCol = ident(opts.duration ?? "Duration");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "otel.traceRoles");
    return Object.freeze({
      eventTime: timeCol,
      entityKeys: Object.freeze([traceIdCol, spanIdCol]),
      uniqueKeys: true as const,
      measures: Object.freeze([
        Object.freeze([
          durationCol,
          Object.freeze({
            kind: "nonAdditive" as const,
            unit,
            reason: "Span durations are per-span latencies and are not additive across spans.",
          }),
        ] as const),
      ]),
    });
  },
);

/** Standard OpenTelemetry log table role overlay (`eventTime`, `entityKeys`). */
export const logRoles: (opts?: OtelLogColumns) => ScopedRoles<never> = /* @__PURE__ */ takes(
  "otel.logRoles",
  `1 ${LOG_COLS}`,
  (opts: OtelLogColumns = {}): ScopedRoles<never> => {
    const timeCol = ident(opts.time ?? "Timestamp");
    const serviceCol = ident(opts.service ?? "ServiceName");
    return Object.freeze({
      eventTime: timeCol,
      entityKeys: Object.freeze([serviceCol]),
    });
  },
);

/** Assign a `Float64` millisecond duration column (`duration_ms` by default) from raw span `Duration` (default `ns`). */
export const withDurationMs: <S extends Schema = DynamicSchema>(opts?: WithDurationMsOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "otel.withDurationMs",
  "1 duration unit as",
  <S extends Schema = DynamicSchema>(opts: WithDurationMsOptions = {}): FrameFn<S, DynamicSchema> => {
    const durationCol = ident(opts.duration ?? "Duration");
    const outCol = ident(opts.as ?? "duration_ms");
    const unit = opts.unit ?? "ns";
    unitScale(unit, "otel.withDurationMs");
    return ((frame: Frame<S>) => {
      const assigned = (requireFrame(frame, "otel.withDurationMs") as Frame<S>)
        .untyped()
        .assign((r) => ({
          [outCol]: durationMsExpr(r[durationCol]!, unit, "otel.withDurationMs"),
        }))
        .untyped();
      return withOptionalRoles(assigned, {
        measures: Object.freeze([
          Object.freeze([
            outCol,
            nonAdditiveRole("Span duration in milliseconds is per-span latency and cannot be summed across rows.", "ms"),
          ] as const),
        ]),
      });
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 2. Span filters
// ---------------------------------------------------------------------------

/** Filter to root spans (`ParentSpanId == ''` or `NULL`). */
export const rootSpans: <S extends Schema = DynamicSchema>(opts?: RootSpansOptions) => FrameFn<S, S> = /* @__PURE__ */ takes(
  "otel.rootSpans",
  "1 parentSpanId",
  <S extends Schema = DynamicSchema>(opts: RootSpansOptions = {}): FrameFn<S, S> => {
    const parentCol = ident(opts.parentSpanId ?? "ParentSpanId");
    return ((frame: Frame<S>) =>
      (requireFrame(frame, "otel.rootSpans") as Frame<S>)
        .untyped()
        .filter((r) => {
          const p = r[parentCol]!;
          return p.isNull().or(p.cast(t.String).eq(""));
        })
        .typed<S>()) as FrameFn<S, S>;
  },
);

/** Filter to error spans (`StatusCode` in `["STATUS_CODE_ERROR", "Error"]` by default). */
export const errorSpans: <S extends Schema = DynamicSchema>(opts?: ErrorSpansOptions) => FrameFn<S, S> = /* @__PURE__ */ takes(
  "otel.errorSpans",
  "1 status errorCode",
  <S extends Schema = DynamicSchema>(opts: ErrorSpansOptions = {}): FrameFn<S, S> => {
    const statusCol = ident(opts.status ?? "StatusCode");
    const errorCodes = requireErrorCode(opts.errorCode, "otel.errorSpans");
    return ((frame: Frame<S>) =>
      (requireFrame(frame, "otel.errorSpans") as Frame<S>)
        .untyped()
        .filter((r) => errorPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCodes))
        .typed<S>()) as FrameFn<S, S>;
  },
);

/**
 * Filter spans with `duration_ms >= thresholdMs`, attach `duration_ms`, sort slowest-first,
 * and optionally keep top-K per service (`perService`) or overall (`limit`).
 */
export const slowSpans: <S extends Schema = DynamicSchema>(opts: SlowSpansOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "otel.slowSpans",
  `1 ${TRACE_COLS} thresholdMs limit perService`,
  <S extends Schema = DynamicSchema>(opts: SlowSpansOptions): FrameFn<S, DynamicSchema> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "otel.slowSpans() takes an options record.");
    if (typeof opts.thresholdMs !== "number" || !Number.isFinite(opts.thresholdMs) || opts.thresholdMs < 0) {
      fail("E-TYPE", `otel.slowSpans({ thresholdMs }) must be a non-negative finite number, got ${String(opts.thresholdMs)}.`);
    }
    if (opts.limit !== undefined && (!Number.isSafeInteger(opts.limit) || opts.limit < 1)) {
      fail("E-TYPE", `otel.slowSpans({ limit }) must be a positive integer, got ${String(opts.limit)}.`);
    }
    if (opts.perService !== undefined && (!Number.isSafeInteger(opts.perService) || opts.perService < 1)) {
      fail("E-TYPE", `otel.slowSpans({ perService }) must be a positive integer, got ${String(opts.perService)}.`);
    }
    const durationCol = ident(opts.duration ?? "Duration");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "otel.slowSpans");

    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.slowSpans") as Frame<S>;
      const serviceCol = resolveServiceCol(raw, opts.service, "ServiceName");
      const { traceIdCol, spanIdCol } = resolveTraceEntityCols(raw, opts.traceId, opts.spanId);

      let cur = raw
        .untyped()
        .assign((r) => ({
          duration_ms: durationMsExpr(r[durationCol]!, unit, "otel.slowSpans"),
        }))
        .untyped()
        .filter((r) => r["duration_ms"]!.cast(t.Float64).ge(opts.thresholdMs))
        .untyped();

      if (opts.perService !== undefined) {
        const rnCol = "__otel_rn";
        cur = cur
          .assign(() => ({
            [rnCol]: (rowNumber({ orderBy: [desc("duration_ms"), asc(traceIdCol), asc(spanIdCol)] }) as unknown as {
              over(o: { readonly by: readonly string[] }): Expr<TInt, false>;
            }).over({ by: [serviceCol] }),
          }))
          .untyped()
          .filter((r) => r[rnCol]!.le(opts.perService!))
          .untyped()
          .drop(rnCol as never)
          .untyped();
      }

      cur = cur.sortBy(desc("duration_ms"), asc(traceIdCol), asc(spanIdCol)).untyped();
      if (opts.limit !== undefined) cur = cur.limit(opts.limit).untyped();
      return withOptionalRoles(cur, {
        measures: Object.freeze([
          Object.freeze([
            "duration_ms",
            nonAdditiveRole("Span duration in milliseconds is per-span latency and cannot be summed across rows.", "ms"),
          ] as const),
        ]),
      });
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 3. RED Metrics (Rate, Errors, Duration)
// ---------------------------------------------------------------------------

/**
 * Compute time-bucketed RED metrics (`requests`, `rps`, `errors`, `error_rate`, `avg_ms`, `p50_ms`, `p95_ms`, `p99_ms`)
 * grouped by `[bucket, ...by]` (default `every: "1m"`, `by: ["ServiceName"]`, filtering entry `SpanKind` spans when present).
 */
export const redMetrics: <S extends Schema = DynamicSchema>(opts?: RedMetricsOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "otel.redMetrics",
  `1 ${TRACE_COLS} every tz bucketAs by spanKind spanKindCol quantiles approx`,
  <S extends Schema = DynamicSchema>(opts: RedMetricsOptions = {}): FrameFn<S, DynamicSchema> => {
    const durationCol = ident(opts.duration ?? "Duration");
    const statusCol = ident(opts.status ?? "StatusCode");
    const errorCodes = requireErrorCode(opts.errorCode, "otel.redMetrics");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "otel.redMetrics");
    const every = opts.every ?? "1m";
    const dur = fixedDuration(every);
    const bucketSeconds = Number(BigInt(dur.ns)) / 1e9;
    const bucketCol = ident(opts.bucketAs ?? "bucket");
    const durCol = "__otel_dur_ms";
    const floorOpts = opts.tz ? { tz: opts.tz } : undefined;
    const explicitKindCol = opts.spanKindCol !== undefined ? ident(opts.spanKindCol) : undefined;
    const spanKinds = resolveSpanKinds(opts.spanKind, "otel.redMetrics");
    const { quantiles, approx } = resolveQuantiles(opts.quantiles, opts.approx, [0.5, 0.95, 0.99], "otel.redMetrics");

    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.redMetrics") as Frame<S>;
      const timeCol = resolveTimeCol(raw, opts.time, "Timestamp");
      const serviceCol = resolveServiceCol(raw, opts.service, "ServiceName");
      const byCols = byListOf(opts.by, [serviceCol]);

      const filtered = filterSpanKindsIfPresent(raw, spanKinds, explicitKindCol, opts.spanKind, "otel.redMetrics");
      const prepared = filtered
        .assign((r) => ({
          [bucketCol]: floorOpts
            ? r[timeCol]!.dt.floor(every as never, floorOpts as never)
            : r[timeCol]!.dt.floor(every as never),
          [durCol]: durationMsExpr(r[durationCol]!, unit, "otel.redMetrics"),
        }))
        .untyped();

      const groupKeys = [bucketCol, ...byCols];
      const out = prepared
        .groupBy(groupKeys as never)
        .agg((r) => {
          const isErr = errorPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCodes);
          const d = r[durCol]!.cast(t.Float64);
          const reqs = count();
          const errs = count().where(isErr);
          const qObj: Record<string, unknown> = {};
          for (const qc of quantiles) {
            qObj[qc.name] = approx ? d.quantile(qc.q, { approx: true }) : d.quantile(qc.q);
          }
          return {
            requests: reqs,
            rps: reqs.cast(t.Float64).div(bucketSeconds),
            errors: errs,
            error_rate: errs.cast(t.Float64).div(reqs.cast(t.Float64)),
            avg_ms: d.mean(),
            ...qObj,
          };
        })
        .untyped();

      const measures: (readonly [string, Measure])[] = [
        ["requests", additiveRole()],
        ["errors", additiveRole()],
        ["rps", nonAdditiveRole("Throughput rate (requests/sec) cannot be summed across buckets.")],
        ["error_rate", ratioRole("errors", "requests")],
        ["avg_ms", nonAdditiveRole("Average span latency cannot be summed or averaged unweighted across buckets.", "ms")],
        ...quantiles.map((qc) =>
          [qc.name, nonAdditiveRole(`Latency quantile ${qc.name} cannot be summed or averaged across groups.`, "ms")] as const,
        ),
      ];
      return withOptionalRoles(out, { measures: Object.freeze(measures) });
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 4. SLO & Apdex
// ---------------------------------------------------------------------------

/**
 * Standard Apdex aggregate reduction: `(satisfied + 0.5 * tolerated) / total`, where
 * `satisfied` is non-error and `duration_ms <= targetMs`, and `tolerated` is non-error and `targetMs < duration_ms <= 4 * targetMs`.
 * Composes directly inside `.agg(...)` or `.groupBy(...).agg(...)`.
 */
export const apdex: (opts: ApdexOptions) => Agg<TFloat, true> = /* @__PURE__ */ takes(
  "otel.apdex",
  "1 duration targetMs unit status errorCode",
  (opts: ApdexOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "otel.apdex() takes an options record.");
    if (typeof opts.targetMs !== "number" || !Number.isFinite(opts.targetMs) || opts.targetMs <= 0) {
      fail("E-TYPE", `otel.apdex({ targetMs }) must be a positive finite number, got ${String(opts.targetMs)}.`);
    }
    if (!opts.duration || typeof opts.duration !== "object" || typeof (opts.duration as { cast?: unknown }).cast !== "function") {
      fail("E-TYPE", "otel.apdex({ duration }) must be a bound numeric expression (e.g. r.Duration).");
    }
    checkNumericExpr(opts.duration, "otel.apdex({ duration })");
    if (
      opts.status !== undefined &&
      (!opts.status || typeof opts.status !== "object" || typeof (opts.status as { cast?: unknown }).cast !== "function")
    ) {
      fail("E-TYPE", "otel.apdex({ status }) must be a bound expression (e.g. r.StatusCode).");
    }
    const dMs = durationMsExpr(opts.duration as unknown as { cast(type: unknown): Expr<TFloat, boolean> }, opts.unit, "otel.apdex");
    const errorCodes = requireErrorCode(opts.errorCode, "otel.apdex");
    const okPred = opts.status
      ? notErrorPred({ s: opts.status }, "s", errorCodes)
      : undefined;
    const satBase = dMs.le(opts.targetMs);
    const tolBase = dMs.gt(opts.targetMs).and(dMs.le(opts.targetMs * 4));
    const satPred = okPred ? okPred.and(satBase) : satBase;
    const tolPred = okPred ? okPred.and(tolBase) : tolBase;

    const satisfied = count().where(satPred).cast(t.Float64);
    const tolerated = count().where(tolPred).cast(t.Float64);
    const total = count().cast(t.Float64);
    return satisfied.add(tolerated.mul(0.5)).div(total) as unknown as Agg<TFloat, true>;
  },
);

/**
 * Compute SLO compliance & error budget burn (`total`, `good`, `bad`, `sli`, `error_budget_remaining`, `burn_rate`,
 * plus optional latency `quantiles`) per group (default `by: ["ServiceName"]`, `objective: 0.99`, filtering entry `SpanKind` spans when present).
 */
export const sloSummary: <S extends Schema = DynamicSchema>(opts?: SloSummaryOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "otel.sloSummary",
  `1 ${TRACE_COLS} by objective maxLatencyMs spanKind spanKindCol quantiles approx`,
  <S extends Schema = DynamicSchema>(opts: SloSummaryOptions = {}): FrameFn<S, DynamicSchema> => {
    const objective = opts.objective ?? 0.99;
    if (typeof objective !== "number" || !Number.isFinite(objective) || objective <= 0 || objective >= 1) {
      fail("E-TYPE", `otel.sloSummary({ objective }) must be strictly between 0 and 1, got ${String(objective)}.`);
    }
    if (opts.maxLatencyMs !== undefined && (typeof opts.maxLatencyMs !== "number" || !Number.isFinite(opts.maxLatencyMs) || opts.maxLatencyMs <= 0)) {
      fail("E-TYPE", `otel.sloSummary({ maxLatencyMs }) must be a positive finite number, got ${String(opts.maxLatencyMs)}.`);
    }
    const statusCol = ident(opts.status ?? "StatusCode");
    const durationCol = ident(opts.duration ?? "Duration");
    const errorCodes = requireErrorCode(opts.errorCode, "otel.sloSummary");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "otel.sloSummary");
    const budget = 1 - objective;
    const explicitKindCol = opts.spanKindCol !== undefined ? ident(opts.spanKindCol) : undefined;
    const spanKinds = resolveSpanKinds(opts.spanKind, "otel.sloSummary");
    const wantQuantiles = opts.quantiles !== undefined || opts.approx !== undefined;
    const { quantiles, approx } = wantQuantiles
      ? resolveQuantiles(opts.quantiles, opts.approx, [0.95, 0.99], "otel.sloSummary")
      : { quantiles: [] as readonly QuantileCol[], approx: false };

    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.sloSummary") as Frame<S>;
      const serviceCol = resolveServiceCol(raw, opts.service, "ServiceName");
      const byCols = byListOf(opts.by, [serviceCol]);
      const u = filterSpanKindsIfPresent(raw, spanKinds, explicitKindCol, opts.spanKind, "otel.sloSummary");

      const buildMeasures = (r: Readonly<Record<string, unknown>>) => {
        const notErr = notErrorPred(r, statusCol, errorCodes);
        const durExpr =
          opts.maxLatencyMs !== undefined || quantiles.length > 0
            ? durationMsExpr(r[durationCol] as { cast(type: unknown): Expr<TFloat, boolean> }, unit, "otel.sloSummary")
            : undefined;
        const goodPred =
          opts.maxLatencyMs !== undefined
            ? notErr.and(durExpr!.le(opts.maxLatencyMs))
            : notErr;
        const total = count();
        const good = count().where(goodPred);
        const bad = total.sub(good);
        const qObj: Record<string, unknown> = {};
        if (quantiles.length > 0) {
          const d = durExpr!.cast(t.Float64);
          for (const qc of quantiles) {
            qObj[qc.name] = approx ? d.quantile(qc.q, { approx: true }) : d.quantile(qc.q);
          }
        }
        return { total, good, bad, ...qObj };
      };

      const grouped = u.groupBy(byCols as never).agg((r) =>
        buildMeasures(r as unknown as Readonly<Record<string, unknown>>),
      );

      const out = grouped
        .untyped()
        .assign((r) => {
          const total = r["total"]!.cast(t.Float64);
          const good = r["good"]!.cast(t.Float64);
          const bad = r["bad"]!.cast(t.Float64);
          const sli = when([[total.gt(0), good.div(total)]], lit(1, t.Float64));
          const badRatio = when([[total.gt(0), bad.div(total)]], lit(0, t.Float64));
          const burnRate = badRatio.div(budget);
          const remaining = lit(1, t.Float64).sub(burnRate);
          return {
            sli,
            burn_rate: burnRate,
            error_budget_remaining: remaining,
          };
        })
        .untyped();

      const measures: (readonly [string, Measure])[] = [
        ["total", additiveRole()],
        ["good", additiveRole()],
        ["bad", additiveRole()],
        ["sli", ratioRole("good", "total")],
        ["burn_rate", nonAdditiveRole("SLO burn rate is a normalized error ratio and cannot be summed across groups.")],
        ["error_budget_remaining", nonAdditiveRole("Remaining error budget ratio cannot be summed across groups.")],
        ...quantiles.map((qc) =>
          [qc.name, nonAdditiveRole(`Latency quantile ${qc.name} cannot be summed or averaged across groups.`, "ms")] as const,
        ),
      ];
      return withOptionalRoles(out, { measures: Object.freeze(measures) });
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 5. Distributed trace & service dependency graph
// ---------------------------------------------------------------------------

/**
 * Summarize spans per `TraceId`: `span_count`, `error_spans`, `services`, `trace_start`, `trace_end`,
 * `max_span_ms`, `total_span_ms`, and `has_error`.
 */
export const traceSummary: <S extends Schema = DynamicSchema>(opts?: TraceSummaryOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "otel.traceSummary",
  `1 ${TRACE_COLS}`,
  <S extends Schema = DynamicSchema>(opts: TraceSummaryOptions = {}): FrameFn<S, DynamicSchema> => {
    const durationCol = ident(opts.duration ?? "Duration");
    const statusCol = ident(opts.status ?? "StatusCode");
    const errorCodes = requireErrorCode(opts.errorCode, "otel.traceSummary");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "otel.traceSummary");
    const durCol = "__otel_dur_ms";

    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.traceSummary") as Frame<S>;
      const timeCol = resolveTimeCol(raw, opts.time, "Timestamp");
      const { traceIdCol } = resolveTraceEntityCols(raw, opts.traceId, undefined);
      const serviceCol = resolveServiceCol(raw, opts.service, "ServiceName");

      const out = raw
        .untyped()
        .assign((r) => ({
          [durCol]: durationMsExpr(r[durationCol]!, unit, "otel.traceSummary"),
        }))
        .untyped()
        .groupBy(traceIdCol as never)
        .agg((r) => {
          const isErr = errorPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCodes);
          const d = r[durCol]!.cast(t.Float64);
          const errs = count().where(isErr);
          return {
            span_count: count(),
            error_spans: errs,
            services: r[serviceCol]!.nunique(),
            trace_start: r[timeCol]!.min(),
            trace_end: r[timeCol]!.max(),
            max_span_ms: d.max(),
            total_span_ms: d.sum(),
            has_error: errs.gt(0),
          };
        })
        .untyped();

      return withOptionalRoles(out, {
        measures: Object.freeze([
          ["span_count", additiveRole()],
          ["error_spans", additiveRole()],
          ["services", nonAdditiveRole("Distinct service count per trace cannot be summed across overlapping slices.")],
          ["max_span_ms", nonAdditiveRole("Per-trace max span duration cannot be summed across traces.", "ms")],
          ["total_span_ms", additiveRole({ unit: "ms" })],
        ] as const),
      });
    }) as FrameFn<S, DynamicSchema>;
  },
);

/**
 * Derive a service-to-service dependency graph (`caller`, `callee`, `calls`, `errors`, `error_rate`, `avg_ms`, `p95_ms`)
 * by joining child spans (`ParentSpanId != ''`) to parent spans on `(TraceId, ParentSpanId == SpanId)`.
 */
export const serviceDependencies: (spans: AnyFrame, opts?: ServiceDependenciesOptions) => Frame<DynamicSchema> = /* @__PURE__ */ takes(
  "otel.serviceDependencies",
  `2 ${TRACE_COLS} includeSelfCalls quantiles approx`,
  (spans: AnyFrame, opts: ServiceDependenciesOptions = {}): Frame<DynamicSchema> => {
    requireFrame(spans, "otel.serviceDependencies", "spans");
    const { traceIdCol, spanIdCol } = resolveTraceEntityCols(spans, opts.traceId, opts.spanId);
    const parentSpanIdCol = ident(opts.parentSpanId ?? "ParentSpanId");
    const serviceCol = resolveServiceCol(spans, opts.service, "ServiceName");
    const durationCol = ident(opts.duration ?? "Duration");
    const statusCol = ident(opts.status ?? "StatusCode");
    const errorCodes = requireErrorCode(opts.errorCode, "otel.serviceDependencies");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "otel.serviceDependencies");
    const includeSelfCalls = opts.includeSelfCalls ?? false;
    if (typeof includeSelfCalls !== "boolean") {
      fail("E-TYPE", `otel.serviceDependencies({ includeSelfCalls }) must be a boolean, got ${String(includeSelfCalls)}.`);
    }
    const { quantiles, approx } = resolveQuantiles(opts.quantiles, opts.approx, [0.95], "otel.serviceDependencies");

    const base = (spans as Frame<DynamicSchema>).untyped();
    const children = base
      .filter((r) => r[parentSpanIdCol]!.notNull().and(r[parentSpanIdCol]!.cast(t.String).ne("")))
      .untyped()
      .select((r) => ({
        __trace_id: r[traceIdCol]!,
        __parent_id: r[parentSpanIdCol]!,
        callee: r[serviceCol]!,
        __status: r[statusCol]!,
        __dur_ms: durationMsExpr(r[durationCol]!, unit, "otel.serviceDependencies"),
      }))
      .untyped();

    const parents = base
      .select((r) => ({
        __trace_id: r[traceIdCol]!,
        __parent_id: r[spanIdCol]!,
        caller: r[serviceCol]!,
      }))
      .untyped();

    let edges = children
      .join(parents, {
        on: ["__trace_id", "__parent_id"] as never,
        how: "inner",
      })
      .untyped();

    if (!includeSelfCalls) {
      edges = edges.filter((r) => r["caller"]!.ne(r["callee"]!)).untyped();
    }

    const out = edges
      .groupBy(["caller", "callee"] as never)
      .agg((r) => {
        const isErr = errorPred(r as unknown as Readonly<Record<string, unknown>>, "__status", errorCodes);
        const calls = count();
        const errs = count().where(isErr);
        const d = r["__dur_ms"]!.cast(t.Float64);
        const qObj: Record<string, unknown> = {};
        for (const qc of quantiles) {
          qObj[qc.name] = approx ? d.quantile(qc.q, { approx: true }) : d.quantile(qc.q);
        }
        return {
          calls,
          errors: errs,
          error_rate: errs.cast(t.Float64).div(calls.cast(t.Float64)),
          avg_ms: d.mean(),
          ...qObj,
        };
      })
      .untyped();

    const measures: (readonly [string, Measure])[] = [
      ["calls", additiveRole()],
      ["errors", additiveRole()],
      ["error_rate", ratioRole("errors", "calls")],
      ["avg_ms", nonAdditiveRole("Average edge latency cannot be summed or averaged unweighted across edges.", "ms")],
      ...quantiles.map((qc) =>
        [qc.name, nonAdditiveRole(`Edge latency quantile ${qc.name} cannot be summed or averaged across groups.`, "ms")] as const,
      ),
    ];
    return withOptionalRoles(out, { measures: Object.freeze(measures) });
  },
);

// ---------------------------------------------------------------------------
// 6. Log analytics & trace-log correlation
// ---------------------------------------------------------------------------

function logSeverityPreds(r: Readonly<Record<string, unknown>>, sevNumCol?: string, sevTextCol?: string) {
  if (sevNumCol) {
    const n = (r[sevNumCol] as { cast(type: unknown): Expr<TInt, boolean> }).cast(t.Int32);
    return {
      isErr: n.ge(17),
      isWarn: n.ge(13).and(n.lt(17)),
    };
  }
  const txt = (r[sevTextCol!] as { cast(type: unknown): Expr<TStr, boolean> }).cast(t.String).str.upper();
  return {
    isErr: txt.isIn(["ERROR", "FATAL"]),
    isWarn: txt.isIn(["WARN", "WARNING"]),
  };
}

/**
 * Bucket OpenTelemetry logs over time (`every`, default `"1m"`) and `by` (default `["ServiceName"]`)
 * computing `total_logs`, `error_logs`, `warn_logs`, and `error_rate`.
 */
export const logSummary: <S extends Schema = DynamicSchema>(opts?: LogSummaryOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "otel.logSummary",
  `1 ${LOG_COLS} every tz bucketAs by`,
  <S extends Schema = DynamicSchema>(opts: LogSummaryOptions = {}): FrameFn<S, DynamicSchema> => {
    const sevNumCol = opts.severityText && !opts.severityNumber ? undefined : ident(opts.severityNumber ?? "SeverityNumber");
    const sevTextCol = opts.severityText ? ident(opts.severityText) : undefined;
    const every = opts.every ?? "1m";
    fixedDuration(every);
    const bucketCol = ident(opts.bucketAs ?? "bucket");
    const floorOpts = opts.tz ? { tz: opts.tz } : undefined;

    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.logSummary") as Frame<S>;
      const timeCol = resolveTimeCol(raw, opts.time, "Timestamp");
      const serviceCol = resolveServiceCol(raw, opts.service, "ServiceName");
      const byCols = byListOf(opts.by, [serviceCol]);

      const prepared = raw
        .untyped()
        .assign((r) => ({
          [bucketCol]: floorOpts
            ? r[timeCol]!.dt.floor(every as never, floorOpts as never)
            : r[timeCol]!.dt.floor(every as never),
        }))
        .untyped();

      const groupKeys = [bucketCol, ...byCols];
      const out = prepared
        .groupBy(groupKeys as never)
        .agg((r) => {
          const { isErr, isWarn } = logSeverityPreds(r as unknown as Readonly<Record<string, unknown>>, sevNumCol, sevTextCol);
          const total = count();
          const errs = count().where(isErr);
          const warns = count().where(isWarn);
          return {
            total_logs: total,
            error_logs: errs,
            warn_logs: warns,
            error_rate: errs.cast(t.Float64).div(total.cast(t.Float64)),
          };
        })
        .untyped();

      return withOptionalRoles(out, {
        measures: Object.freeze([
          ["total_logs", additiveRole()],
          ["error_logs", additiveRole()],
          ["warn_logs", additiveRole()],
          ["error_rate", ratioRole("error_logs", "total_logs")],
        ] as const),
      });
    }) as FrameFn<S, DynamicSchema>;
  },
);

/**
 * Correlate OpenTelemetry `spans` with `logs` by aggregating log counts per `TraceId` (or `(TraceId, SpanId)` when `bySpan: true`)
 * and left-joining `log_count`, `error_log_count`, and `warn_log_count` onto `spans` with `0` defaults.
 */
export const correlateLogs: (spans: AnyFrame, logs: AnyFrame, opts?: CorrelateLogsOptions) => Frame<DynamicSchema> = /* @__PURE__ */ takes(
  "otel.correlateLogs",
  "3 bySpan traceId spanId severityNumber severityText logTraceId logSpanId",
  (spans: AnyFrame, logs: AnyFrame, opts: CorrelateLogsOptions = {}): Frame<DynamicSchema> => {
    requireFrame(spans, "otel.correlateLogs", "spans");
    requireFrame(logs, "otel.correlateLogs", "logs");
    const bySpan = opts.bySpan ?? false;
    if (typeof bySpan !== "boolean") {
      fail("E-TYPE", `otel.correlateLogs({ bySpan }) must be a boolean, got ${String(bySpan)}.`);
    }
    const { traceIdCol: spanTraceCol, spanIdCol } = resolveTraceEntityCols(spans, opts.traceId, opts.spanId);
    const logTraceCol = opts.logTraceId !== undefined ? ident(opts.logTraceId) : spanTraceCol;
    const logSpanCol = opts.logSpanId !== undefined ? ident(opts.logSpanId) : spanIdCol;
    const sevNumCol = opts.severityText && !opts.severityNumber ? undefined : ident(opts.severityNumber ?? "SeverityNumber");
    const sevTextCol = opts.severityText ? ident(opts.severityText) : undefined;

    const logsFrame = (logs as Frame<DynamicSchema>).untyped();
    const renamedLogs = logsFrame
      .select((r) => ({
        [spanTraceCol]: r[logTraceCol]!,
        ...(bySpan ? { [spanIdCol]: r[logSpanCol]! } : {}),
        ...(sevNumCol ? { __sev_num: r[sevNumCol]! } : {}),
        ...(sevTextCol ? { __sev_txt: r[sevTextCol]! } : {}),
      }))
      .untyped();

    const joinKeys = bySpan ? [spanTraceCol, spanIdCol] : [spanTraceCol];
    const logAgg = renamedLogs
      .groupBy(joinKeys as never)
      .agg((r) => {
        const { isErr, isWarn } = logSeverityPreds(
          r as unknown as Readonly<Record<string, unknown>>,
          sevNumCol ? "__sev_num" : undefined,
          sevTextCol ? "__sev_txt" : undefined,
        );
        return {
          __log_count: count(),
          __error_log_count: count().where(isErr),
          __warn_log_count: count().where(isWarn),
        };
      })
      .untyped();

    const joined = (spans as Frame<DynamicSchema>)
      .untyped()
      .join(logAgg, { on: joinKeys as never, how: "left" })
      .untyped()
      .assign((r) => ({
        log_count: r["__log_count"]!.fillNull(0),
        error_log_count: r["__error_log_count"]!.fillNull(0),
        warn_log_count: r["__warn_log_count"]!.fillNull(0),
      }))
      .untyped()
      .drop("__log_count" as never, "__error_log_count" as never, "__warn_log_count" as never)
      .untyped();

    const logCountMeasure = bySpan
      ? additiveRole()
      : nonAdditiveRole("Trace-level log counts attached per span would double-count if summed across spans of the same trace.");
    return withOptionalRoles(joined, {
      measures: Object.freeze([
        ["log_count", logCountMeasure],
        ["error_log_count", logCountMeasure],
        ["warn_log_count", logCountMeasure],
      ] as const),
    });
  },
);

/** Namespace bundle mirroring `@chdf/chdf/packs/otel` named exports. */
export const otel: OtelNamespace = /* @__PURE__ */ Object.freeze({
  traceRoles,
  logRoles,
  withDurationMs,
  rootSpans,
  errorSpans,
  slowSpans,
  redMetrics,
  apdex,
  sloSummary,
  traceSummary,
  serviceDependencies,
  logSummary,
  correlateLogs,
});
