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
import { takes } from "../takes.ts";
import { t as tImpl } from "../types.ts";
import { fixedDuration } from "../value.ts";
import { checkNumericExpr, requireFrame } from "./_cols.ts";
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
  readonly errorCode?: string;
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
  readonly errorCode?: string;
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
}

export interface ApdexOptions {
  /** Span duration expression (in `unit`, default `"ns"`). */
  readonly duration: OtelNumExpr;
  /** Satisfied threshold in milliseconds (`T`). Tolerated is `(T, 4*T]`. */
  readonly targetMs: number;
  /** Unit of `duration` expression (default `"ns"`). */
  readonly unit?: OtelDurationUnit;
  /** Optional status expression; rows matching `errorCode` (default `"STATUS_CODE_ERROR"`) count as frustrated. */
  readonly status?: PackStrExpr;
  /** Error status code value (default `"STATUS_CODE_ERROR"`). */
  readonly errorCode?: string;
}

export interface SloSummaryOptions extends OtelTraceColumns {
  /** Grouping columns (default `["ServiceName"]`). Pass `[]` for a whole-table summary. */
  readonly by?: string | readonly string[];
  /** Target SLO ratio in `(0, 1)`, e.g. `0.999` for 99.9% (default `0.99`). */
  readonly objective?: number;
  /** Optional maximum latency in milliseconds for a span to count as a good event. */
  readonly maxLatencyMs?: number;
}

export interface TraceSummaryOptions extends OtelTraceColumns {}

export interface ServiceDependenciesOptions extends OtelTraceColumns {
  /** Include self-calls where `caller == callee` (default `false`). */
  readonly includeSelfCalls?: boolean;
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

function requireErrorCode(val: unknown, caller: string): string {
  const code = val ?? "STATUS_CODE_ERROR";
  if (typeof code !== "string") {
    fail("E-TYPE", `${caller}({ errorCode }) must be a string, got ${code === null ? "null" : typeof code}.`);
  }
  return code;
}

function errorPred(r: Readonly<Record<string, unknown>>, statusCol: string, errorCode: string): Expr<TBool, boolean> {
  const col = r[statusCol] as { cast(type: unknown): { eq(v: string): Expr<TBool, boolean> } };
  return col.cast(t.String).eq(errorCode);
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
    return ((frame: Frame<S>) =>
      (requireFrame(frame, "otel.withDurationMs") as Frame<S>)
        .untyped()
        .assign((r) => ({
          [outCol]: durationMsExpr(r[durationCol]!, unit, "otel.withDurationMs"),
        }))
        .untyped()) as FrameFn<S, DynamicSchema>;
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

/** Filter to error spans (`StatusCode == 'STATUS_CODE_ERROR'`). */
export const errorSpans: <S extends Schema = DynamicSchema>(opts?: ErrorSpansOptions) => FrameFn<S, S> = /* @__PURE__ */ takes(
  "otel.errorSpans",
  "1 status errorCode",
  <S extends Schema = DynamicSchema>(opts: ErrorSpansOptions = {}): FrameFn<S, S> => {
    const statusCol = ident(opts.status ?? "StatusCode");
    const errorCode = requireErrorCode(opts.errorCode, "otel.errorSpans");
    return ((frame: Frame<S>) =>
      (requireFrame(frame, "otel.errorSpans") as Frame<S>)
        .untyped()
        .filter((r) => errorPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCode))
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
    const serviceCol = ident(opts.service ?? "ServiceName");
    const traceIdCol = ident(opts.traceId ?? "TraceId");
    const spanIdCol = ident(opts.spanId ?? "SpanId");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "otel.slowSpans");

    return ((frame: Frame<S>) => {
      let cur = (requireFrame(frame, "otel.slowSpans") as Frame<S>)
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
      return cur;
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 3. RED Metrics (Rate, Errors, Duration)
// ---------------------------------------------------------------------------

/**
 * Compute time-bucketed RED metrics (`requests`, `rps`, `errors`, `error_rate`, `avg_ms`, `p50_ms`, `p95_ms`, `p99_ms`)
 * grouped by `[bucket, ...by]` (default `every: "1m"`, `by: ["ServiceName"]`).
 */
export const redMetrics: <S extends Schema = DynamicSchema>(opts?: RedMetricsOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "otel.redMetrics",
  `1 ${TRACE_COLS} every tz bucketAs by`,
  <S extends Schema = DynamicSchema>(opts: RedMetricsOptions = {}): FrameFn<S, DynamicSchema> => {
    const timeCol = ident(opts.time ?? "Timestamp");
    const serviceCol = ident(opts.service ?? "ServiceName");
    const durationCol = ident(opts.duration ?? "Duration");
    const statusCol = ident(opts.status ?? "StatusCode");
    const errorCode = requireErrorCode(opts.errorCode, "otel.redMetrics");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "otel.redMetrics");
    const every = opts.every ?? "1m";
    const dur = fixedDuration(every);
    const bucketSeconds = Number(BigInt(dur.ns)) / 1e9;
    const bucketCol = ident(opts.bucketAs ?? "bucket");
    const byCols = byListOf(opts.by, [serviceCol]);
    const durCol = "__otel_dur_ms";
    const floorOpts = opts.tz ? { tz: opts.tz } : undefined;

    return ((frame: Frame<S>) => {
      const prepared = (requireFrame(frame, "otel.redMetrics") as Frame<S>)
        .untyped()
        .assign((r) => ({
          [bucketCol]: floorOpts
            ? r[timeCol]!.dt.floor(every as never, floorOpts as never)
            : r[timeCol]!.dt.floor(every as never),
          [durCol]: durationMsExpr(r[durationCol]!, unit, "otel.redMetrics"),
        }))
        .untyped();

      const groupKeys = [bucketCol, ...byCols];
      return prepared
        .groupBy(groupKeys as never)
        .agg((r) => {
          const isErr = errorPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCode);
          const d = r[durCol]!.cast(t.Float64);
          const reqs = count();
          const errs = count().where(isErr);
          return {
            requests: reqs,
            rps: reqs.cast(t.Float64).div(bucketSeconds),
            errors: errs,
            error_rate: errs.cast(t.Float64).div(reqs.cast(t.Float64)),
            avg_ms: d.mean(),
            p50_ms: d.quantile(0.5),
            p95_ms: d.quantile(0.95),
            p99_ms: d.quantile(0.99),
          };
        })
        .untyped();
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
    const errorCode = requireErrorCode(opts.errorCode, "otel.apdex");
    const okPred = opts.status
      ? (opts.status as unknown as { cast(type: unknown): { ne(v: string): Expr<TBool, boolean> } }).cast(t.String).ne(errorCode)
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
 * Compute SLO compliance & error budget burn (`total`, `good`, `bad`, `sli`, `error_budget_remaining`, `burn_rate`)
 * per group (default `by: ["ServiceName"]`, `objective: 0.99`).
 */
export const sloSummary: <S extends Schema = DynamicSchema>(opts?: SloSummaryOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "otel.sloSummary",
  `1 ${TRACE_COLS} by objective maxLatencyMs`,
  <S extends Schema = DynamicSchema>(opts: SloSummaryOptions = {}): FrameFn<S, DynamicSchema> => {
    const objective = opts.objective ?? 0.99;
    if (typeof objective !== "number" || !Number.isFinite(objective) || objective <= 0 || objective >= 1) {
      fail("E-TYPE", `otel.sloSummary({ objective }) must be strictly between 0 and 1, got ${String(objective)}.`);
    }
    if (opts.maxLatencyMs !== undefined && (typeof opts.maxLatencyMs !== "number" || !Number.isFinite(opts.maxLatencyMs) || opts.maxLatencyMs <= 0)) {
      fail("E-TYPE", `otel.sloSummary({ maxLatencyMs }) must be a positive finite number, got ${String(opts.maxLatencyMs)}.`);
    }
    const serviceCol = ident(opts.service ?? "ServiceName");
    const statusCol = ident(opts.status ?? "StatusCode");
    const durationCol = ident(opts.duration ?? "Duration");
    const errorCode = requireErrorCode(opts.errorCode, "otel.sloSummary");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "otel.sloSummary");
    const byCols = byListOf(opts.by, [serviceCol]);
    const budget = 1 - objective;

    return ((frame: Frame<S>) => {
      const u = (requireFrame(frame, "otel.sloSummary") as Frame<S>).untyped();
      const buildMeasures = (r: Readonly<Record<string, unknown>>) => {
        const notErr = (r[statusCol] as { cast(type: unknown): { ne(v: string): Expr<TBool, boolean> } })
          .cast(t.String)
          .ne(errorCode);
        const goodPred =
          opts.maxLatencyMs !== undefined
            ? notErr.and(
                durationMsExpr(r[durationCol] as { cast(type: unknown): Expr<TFloat, boolean> }, unit, "otel.sloSummary").le(
                  opts.maxLatencyMs,
                ),
              )
            : notErr;
        const total = count();
        const good = count().where(goodPred);
        const bad = total.sub(good);
        return { total, good, bad };
      };

      const grouped = u.groupBy(byCols as never).agg((r) =>
        buildMeasures(r as unknown as Readonly<Record<string, unknown>>),
      );

      return grouped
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
    const timeCol = ident(opts.time ?? "Timestamp");
    const traceIdCol = ident(opts.traceId ?? "TraceId");
    const serviceCol = ident(opts.service ?? "ServiceName");
    const durationCol = ident(opts.duration ?? "Duration");
    const statusCol = ident(opts.status ?? "StatusCode");
    const errorCode = requireErrorCode(opts.errorCode, "otel.traceSummary");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "otel.traceSummary");
    const durCol = "__otel_dur_ms";

    return ((frame: Frame<S>) =>
      (requireFrame(frame, "otel.traceSummary") as Frame<S>)
        .untyped()
        .assign((r) => ({
          [durCol]: durationMsExpr(r[durationCol]!, unit, "otel.traceSummary"),
        }))
        .untyped()
        .groupBy(traceIdCol as never)
        .agg((r) => {
          const isErr = errorPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCode);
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
        .untyped()) as FrameFn<S, DynamicSchema>;
  },
);

/**
 * Derive a service-to-service dependency graph (`caller`, `callee`, `calls`, `errors`, `error_rate`, `avg_ms`, `p95_ms`)
 * by joining child spans (`ParentSpanId != ''`) to parent spans on `(TraceId, ParentSpanId == SpanId)`.
 */
export const serviceDependencies: (spans: AnyFrame, opts?: ServiceDependenciesOptions) => Frame<DynamicSchema> = /* @__PURE__ */ takes(
  "otel.serviceDependencies",
  `2 ${TRACE_COLS} includeSelfCalls`,
  (spans: AnyFrame, opts: ServiceDependenciesOptions = {}): Frame<DynamicSchema> => {
    requireFrame(spans, "otel.serviceDependencies", "spans");
    const traceIdCol = ident(opts.traceId ?? "TraceId");
    const spanIdCol = ident(opts.spanId ?? "SpanId");
    const parentSpanIdCol = ident(opts.parentSpanId ?? "ParentSpanId");
    const serviceCol = ident(opts.service ?? "ServiceName");
    const durationCol = ident(opts.duration ?? "Duration");
    const statusCol = ident(opts.status ?? "StatusCode");
    const errorCode = requireErrorCode(opts.errorCode, "otel.serviceDependencies");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "otel.serviceDependencies");
    const includeSelfCalls = opts.includeSelfCalls ?? false;
    if (typeof includeSelfCalls !== "boolean") {
      fail("E-TYPE", `otel.serviceDependencies({ includeSelfCalls }) must be a boolean, got ${String(includeSelfCalls)}.`);
    }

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

    return edges
      .groupBy(["caller", "callee"] as never)
      .agg((r) => {
        const isErr = errorPred(r as unknown as Readonly<Record<string, unknown>>, "__status", errorCode);
        const calls = count();
        const errs = count().where(isErr);
        const d = r["__dur_ms"]!.cast(t.Float64);
        return {
          calls,
          errors: errs,
          error_rate: errs.cast(t.Float64).div(calls.cast(t.Float64)),
          avg_ms: d.mean(),
          p95_ms: d.quantile(0.95),
        };
      })
      .untyped();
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
    const timeCol = ident(opts.time ?? "Timestamp");
    const serviceCol = ident(opts.service ?? "ServiceName");
    const sevNumCol = opts.severityText && !opts.severityNumber ? undefined : ident(opts.severityNumber ?? "SeverityNumber");
    const sevTextCol = opts.severityText ? ident(opts.severityText) : undefined;
    const every = opts.every ?? "1m";
    fixedDuration(every);
    const bucketCol = ident(opts.bucketAs ?? "bucket");
    const byCols = byListOf(opts.by, [serviceCol]);
    const floorOpts = opts.tz ? { tz: opts.tz } : undefined;

    return ((frame: Frame<S>) => {
      const prepared = (requireFrame(frame, "otel.logSummary") as Frame<S>)
        .untyped()
        .assign((r) => ({
          [bucketCol]: floorOpts
            ? r[timeCol]!.dt.floor(every as never, floorOpts as never)
            : r[timeCol]!.dt.floor(every as never),
        }))
        .untyped();

      const groupKeys = [bucketCol, ...byCols];
      return prepared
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
    const spanTraceCol = ident(opts.traceId ?? "TraceId");
    const spanIdCol = ident(opts.spanId ?? "SpanId");
    const logTraceCol = ident(opts.logTraceId ?? opts.traceId ?? "TraceId");
    const logSpanCol = ident(opts.logSpanId ?? opts.spanId ?? "SpanId");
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

    return (spans as Frame<DynamicSchema>)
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
