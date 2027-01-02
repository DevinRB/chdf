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
  AsSchema,
  ColType,
  CountCol,
  DynamicSchema,
  Expr,
  FixedDurationInput,
  Frame,
  FrameFn,
  LocalFrame,
  Measure,
  Schema,
  ScopedRoles,
  Simplify,
  TBool,
  TFloat,
  TInt,
  TStr,
  TTime,
  TypeSpecs,
} from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { fail } from "../errors.ts";
import { ago as agoImpl, ascSpec, count as countImpl, descSpec, literal, ranking, when as whenImpl } from "../expr.ts";
import { given, takes } from "../takes.ts";
import { t as tImpl } from "../types.ts";
import { fixedDuration } from "../value.ts";
import { checkNumericExpr, dualFrame, requireCol, requireFrame } from "./_cols.ts";
import {
  DAY_NS,
  additiveRole,
  byListOf,
  errorStatusPred,
  floorExpr,
  formatPctLabel,
  frameColsOf,
  hasColNamed,
  isFrameLike,
  isPlainRecord,
  nonAdditiveRole,
  nonInferredEntityKeys,
  optionalCol,
  ratioRole,
  requireBool,
  requireErrorCode,
  requireStringList,
  requireTemporalCol,
  requireTz,
  resolveApproxQuantiles,
  resolveOrderSpec,
  resolveTimeAlias,
  resolveTimeCol,
  scaledMsExpr,
  unitScale,
  withOptionalRoles,
  type PackQuantileSpec,
} from "./_shared.ts";
import type {
  EntityKeysOfFrame,
  FrameLike,
  KeysOf,
  MatchingFrame,
  PackAggSchema,
  PackAssign,
  PackDurationUnit,
  PackNumExpr,
  PackSingleFloat,
  PackStrExpr,
  QuantileCols,
  QuantilePctName,
  SameFrame,
  SchemaOfFrame,
  SingleEntityKeyOfFrame,
  SingleLiteralKey,
} from "./_types.ts";

const t = tImpl as unknown as TypeSpecs;
const count = countImpl as unknown as typeof C.count;
const lit = literal as unknown as typeof C.lit;
const when = whenImpl as unknown as typeof C.when;
const asc = ascSpec as unknown as typeof C.asc;
const desc = descSpec as unknown as typeof C.desc;
const ago = agoImpl as unknown as typeof C.ago;
const rowNumber = ((options?: unknown) => ranking("rowNumber", options)) as unknown as typeof C.rowNumber;

export type OtelDurationUnit = PackDurationUnit;
export type OtelNumExpr = PackNumExpr;

export interface OtelTraceColumns {
  /** Timestamp column name (alias for `time`, default annotated `eventTime` or `"Timestamp"`). */
  readonly on?: string;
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
  /** Timestamp column name (alias for `time`, default annotated `eventTime` or `"Timestamp"`). */
  readonly on?: string;
  readonly time?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly service?: string;
  readonly severityText?: string;
  readonly severityNumber?: string;
}

export interface WithDurationMsOptions<As extends string = "duration_ms"> {
  readonly duration?: string;
  /** Unit of `duration` column (default `"ns"`). */
  readonly durationUnit?: OtelDurationUnit;
  /** @deprecated Prefer `durationUnit`. Unit of `duration` column (default `"ns"`). */
  readonly unit?: OtelDurationUnit;
  readonly as?: As;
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

export interface RedMetricsOptions<
  By extends string | readonly string[] | undefined = undefined,
  BucketAs extends string = "bucket",
  Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
  Service extends string | undefined = undefined,
> extends Omit<OtelTraceColumns, "service"> {
  readonly service?: Service;
  /** Time bucket width (default `"1m"`). */
  readonly every?: FixedDurationInput;
  /** Time zone for calendar/sub-day bucketing when needed. */
  readonly tz?: string;
  /** Output bucket column name (default `"bucket"`). */
  readonly bucketAs?: BucketAs;
  /** Grouping columns alongside the time bucket (default `["ServiceName"]`). */
  readonly by?: By;
  /**
   * Filter by OpenTelemetry `SpanKind` before computing RED metrics.
   * Defaults to entry spans (`["SPAN_KIND_SERVER", "Server", "SPAN_KIND_CONSUMER", "Consumer"]`)
   * when `SpanKind` exists on the input schema; skipped when absent; pass `"all"` to disable filtering.
   */
  readonly spanKind?: string | readonly string[] | "all";
  /** Custom `SpanKind` column name (default `"SpanKind"`). */
  readonly spanKindCol?: string;
  /** Latency quantiles in `[0, 1]` to compute (default `[0.5, 0.95, 0.99]`). */
  readonly quantiles?: Quantiles;
  /** When `true`, uses ClickHouse approximate quantiles (`quantileTDigest` / `quantile(..., { approx: true })`). */
  readonly approx?: boolean;
}

export interface ApdexOptions {
  /** Span duration expression (in `durationUnit`, default `"ns"`). */
  readonly duration: OtelNumExpr;
  /** Satisfied threshold in milliseconds (`T`). Tolerated is `(T, 4*T]`. */
  readonly targetMs: number;
  /** Unit of `duration` expression (default `"ns"`). */
  readonly durationUnit?: OtelDurationUnit;
  /** @deprecated Prefer `durationUnit`. Unit of `duration` expression (default `"ns"`). */
  readonly unit?: OtelDurationUnit;
  /** Optional status expression; rows matching `errorCode` (default `["STATUS_CODE_ERROR", "Error"]`) count as frustrated. */
  readonly status?: PackStrExpr;
  /** Error status code value(s) (default `["STATUS_CODE_ERROR", "Error"]`). */
  readonly errorCode?: string | readonly string[];
}

export interface SloSummaryOptions<
  By extends string | readonly string[] | undefined = undefined,
  Quantiles extends readonly number[] | undefined = undefined,
  Service extends string | undefined = undefined,
  Approx extends boolean | undefined = undefined,
> extends Omit<OtelTraceColumns, "service"> {
  readonly service?: Service;
  /** Grouping columns (default `["ServiceName"]`). Pass `[]` for a whole-table summary. */
  readonly by?: By;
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
  readonly quantiles?: Quantiles;
  /** When `true`, uses ClickHouse approximate quantiles (`quantile(..., { approx: true })`). Defaults `quantiles` to `[0.95, 0.99]` if omitted. */
  readonly approx?: Approx;
}

export interface TraceSummaryOptions<
  TraceId extends string | undefined = undefined,
  SpanName extends string | undefined = undefined,
> extends Omit<OtelTraceColumns, "traceId" | "spanName"> {
  readonly traceId?: TraceId;
  readonly spanName?: SpanName;
}

export interface ServiceDependenciesOptions<Quantiles extends readonly number[] = readonly [0.95]> extends OtelTraceColumns {
  /** Include self-calls where `caller == callee` (default `false`). */
  readonly includeSelfCalls?: boolean;
  /** Latency quantiles in `[0, 1]` to compute (default `[0.95]`). */
  readonly quantiles?: Quantiles;
  /** When `true`, uses ClickHouse approximate quantiles (`quantile(..., { approx: true })`). */
  readonly approx?: boolean;
}

export interface LogSummaryOptions<
  By extends string | readonly string[] | undefined = undefined,
  BucketAs extends string = "bucket",
  Service extends string | undefined = undefined,
> extends Omit<OtelLogColumns, "service"> {
  readonly service?: Service;
  /** Time bucket width (default `"1m"`). */
  readonly every?: FixedDurationInput;
  /** Time zone for bucketing when needed. */
  readonly tz?: string;
  /** Output bucket column name (default `"bucket"`). */
  readonly bucketAs?: BucketAs;
  /** Grouping columns alongside the time bucket (default `["ServiceName"]`). */
  readonly by?: By;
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

type OtelServiceGroupKeys<
  S extends Schema,
  By extends string | readonly string[] | undefined,
  Service extends string | undefined,
  SingleEK extends string = never,
> = [By] extends [undefined]
  ? [Service] extends [undefined]
    ? [keyof S & SingleEK] extends [never]
      ? "ServiceName" extends keyof S
        ? "ServiceName"
        : string
      : keyof S & SingleEK
    : [Service] extends [string]
      ? Service
      : string
  : KeysOf<By>;

type OtelTraceGroupKey<
  S extends Schema,
  TraceId extends string | undefined,
  EK extends string = never,
> = [TraceId] extends [undefined]
  ? [SingleLiteralKey<keyof S & EK>] extends [never]
    ? [keyof S & EK] extends [never]
      ? "TraceId" extends keyof S
        ? "TraceId"
        : string
      : "TraceId" extends keyof S & EK
        ? "TraceId"
        : string
    : SingleLiteralKey<keyof S & EK>
  : [TraceId] extends [string]
    ? TraceId
    : string;

type SloQuantiles<
  Quantiles extends readonly number[] | undefined,
  Approx extends boolean | undefined,
> = Quantiles extends readonly number[]
  ? Quantiles
  : [Approx] extends [true]
    ? readonly [0.95, 0.99]
    : readonly [];

export type RedMetricsSchema<
  S extends Schema,
  By extends string | readonly string[] | undefined = undefined,
  BucketAs extends string = "bucket",
  Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
  Service extends string | undefined = undefined,
  SingleEK extends string = never,
> = string extends BucketAs
  ? DynamicSchema
  : PackAggSchema<
      S,
      OtelServiceGroupKeys<S, By, Service, SingleEK>,
      {
        readonly [K in BucketAs]: ColType<TTime, false>;
      } & {
        readonly requests: CountCol;
        readonly rps: ColType<TFloat, false>;
        readonly errors: CountCol;
        readonly error_rate: ColType<TFloat, false>;
        readonly avg_ms: ColType<TFloat, true>;
      } & QuantileCols<Quantiles, "p", "_ms">,
      ColType<TStr, false>
    >;

export type SloSummarySchema<
  S extends Schema,
  By extends string | readonly string[] | undefined = undefined,
  Quantiles extends readonly number[] | undefined = undefined,
  Service extends string | undefined = undefined,
  Approx extends boolean | undefined = undefined,
  SingleEK extends string = never,
> = PackAggSchema<
  S,
  OtelServiceGroupKeys<S, By, Service, SingleEK>,
  {
    readonly total: CountCol;
    readonly good: CountCol;
    readonly bad: ColType<TInt<64, true>, false>;
    readonly sli: ColType<TFloat, false>;
    readonly burn_rate: ColType<TFloat, false>;
    readonly error_budget_remaining: ColType<TFloat, false>;
  } & QuantileCols<SloQuantiles<Quantiles, Approx>, "p", "_ms">,
  ColType<TStr, false>
>;

type TraceHasSpanName<S extends Schema, SpanName extends string | undefined> =
  [SpanName] extends [string] ? true : "SpanName" extends keyof S ? true : false;

export type TraceSummarySchema<
  S extends Schema,
  TraceId extends string | undefined = undefined,
  SpanName extends string | undefined = undefined,
  EK extends string = never,
> = PackAggSchema<
  S,
  OtelTraceGroupKey<S, TraceId, EK>,
  {
    readonly span_count: CountCol;
    readonly error_spans: CountCol;
    readonly services: CountCol;
    readonly root_service: ColType<TStr, true>;
  } & (TraceHasSpanName<S, SpanName> extends true ? { readonly root_span_name: ColType<TStr, true> } : {}) & {
      readonly trace_start: ColType<TTime, true>;
      readonly trace_end: ColType<TTime, true>;
      readonly max_span_ms: ColType<TFloat, true>;
      readonly total_span_ms: ColType<TFloat, false>;
      readonly has_error: ColType<TBool, false>;
    },
  ColType<TStr, false>
>;

export type ServiceDependenciesSchema<Quantiles extends readonly number[] = readonly [0.95]> =
  string extends QuantilePctName<Quantiles[number]>
    ? DynamicSchema
    : AsSchema<
        Simplify<
          {
            readonly caller: ColType<TStr, false>;
            readonly callee: ColType<TStr, false>;
            readonly calls: CountCol;
            readonly errors: CountCol;
            readonly error_rate: ColType<TFloat, false>;
            readonly avg_ms: ColType<TFloat, true>;
          } & QuantileCols<Quantiles, "p", "_ms">
        >
      >;

export type LogSummarySchema<
  S extends Schema,
  By extends string | readonly string[] | undefined = undefined,
  BucketAs extends string = "bucket",
  Service extends string | undefined = undefined,
  SingleEK extends string = never,
> = string extends BucketAs
  ? DynamicSchema
  : PackAggSchema<
      S,
      OtelServiceGroupKeys<S, By, Service, SingleEK>,
      {
        readonly [K in BucketAs]: ColType<TTime, false>;
      } & {
        readonly total_logs: CountCol;
        readonly error_logs: CountCol;
        readonly warn_logs: CountCol;
        readonly error_rate: ColType<TFloat, false>;
      },
      ColType<TStr, false>
    >;

export type CorrelateLogsSchema<S extends Schema> = PackAssign<
  S,
  {
    readonly log_count: CountCol;
    readonly error_log_count: CountCol;
    readonly warn_log_count: CountCol;
  }
>;

export interface CounterRateOptions {
  /** Cumulative counter value column (default `"value"`). */
  readonly value?: string;
  /** Timestamp column (alias for `time`, default `eventTime` role or `"timestamp"`). */
  readonly on?: string;
  /** Timestamp column (default `eventTime` role or `"timestamp"`). */
  readonly time?: string;
  /** Series partition key column(s) (default non-inferred `entityKeys` role or unpartitioned). */
  readonly by?: string | readonly string[];
  /** Rate unit denominator: `"second"` (default), `"minute"`, or `"hour"`. */
  readonly per?: "second" | "minute" | "hour";
  /** Optional OTel `StartTimeUnixNano` / start-time column; changes trigger reset detection even if `current >= previous`. */
  readonly startTimeCol?: string;
}

export interface HistogramQuantilesOptions<
  Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
  By extends string | readonly string[] | undefined = undefined,
> {
  /** Explicit upper bounds array column for OTel wide histograms (default `"explicit_bounds"`). */
  readonly boundsCol?: string;
  /** Bucket counts array column for OTel wide histograms (default `"bucket_counts"`). */
  readonly countsCol?: string;
  /** Optional statically known ascending explicit upper bounds (avoids probing `explicit_bounds` dynamically). */
  readonly bounds?: readonly number[];
  /** Long-format upper bound column (`le`); when set, switches to Prometheus-style row-per-bucket mode. */
  readonly le?: string;
  /** Long-format count column (default `"count"` when `le` is set). */
  readonly countCol?: string;
  /** When `true` in long (`le`) mode, treats `countCol` as Prometheus cumulative counts and derives bucket deltas. */
  readonly cumulative?: boolean;
  /** Lower bound of the first finite bucket (default `0`). */
  readonly minBound?: number;
  /** Interpolation mode within the matching bucket: `"linear"` (default) or `"exponential"`. */
  readonly mode?: "linear" | "exponential";
  /** Maximum wide histogram buckets scanned when `bounds` is omitted (default `16`, max `64`). */
  readonly maxBuckets?: number;
  /** Quantiles in `(0, 1]` to compute (default `[0.5, 0.95, 0.99]`). */
  readonly quantiles?: Quantiles;
  /** Grouping columns (default `[]` for global summary). */
  readonly by?: By;
}

export interface BurnRateAlertOptions<
  By extends string | readonly string[] | undefined = undefined,
  Service extends string | undefined = undefined,
> extends Omit<OtelTraceColumns, "service"> {
  readonly service?: Service;
  /** Grouping columns (default `["ServiceName"]`). Pass `[]` for a whole-table alert. */
  readonly by?: By;
  /** Target SLO ratio in `(0, 1)` (default `0.999`). */
  readonly objective?: number;
  /** Long burn-rate window (default `"1h"`). */
  readonly longWindow?: FixedDurationInput;
  /** Short burn-rate window (default `"5m"`, must be <= `longWindow`). */
  readonly shortWindow?: FixedDurationInput;
  /** Alert burn-rate threshold applied to both long and short windows (default `14.4`). */
  readonly burnThreshold?: number;
  /** Optional maximum latency in milliseconds for a span to count as good. */
  readonly maxLatencyMs?: number;
  /** Filter by OpenTelemetry `SpanKind` (default entry spans when present; pass `"all"` to disable). */
  readonly spanKind?: string | readonly string[] | "all";
  /** Custom `SpanKind` column name (default `"SpanKind"`). */
  readonly spanKindCol?: string;
}

type BurnRateGroupKeys<
  S extends Schema,
  By extends string | readonly string[] | undefined,
  Service extends string | undefined,
  SingleEK extends string = never,
> = [By] extends [undefined]
  ? [Service] extends [undefined]
    ? "ServiceName" extends keyof S
      ? "ServiceName"
      : [keyof S & SingleEK] extends [never]
        ? string
        : keyof S & SingleEK
    : [Service] extends [string]
      ? Service
      : string
  : KeysOf<By>;

export type BurnRateAlertSchema<
  S extends Schema = DynamicSchema,
  By extends string | readonly string[] | undefined = undefined,
  Service extends string | undefined = undefined,
  SingleEK extends string = never,
> = PackAggSchema<
  S,
  BurnRateGroupKeys<S, By, Service, SingleEK>,
  {
    readonly long_total: CountCol;
    readonly long_bad: CountCol;
    readonly short_total: CountCol;
    readonly short_bad: CountCol;
    readonly long_burn_rate: ColType<TFloat, false>;
    readonly short_burn_rate: ColType<TFloat, false>;
    readonly is_burning: ColType<TBool, false>;
  },
  ColType<TStr, false>
>;

export type CounterRateSchema<S extends Schema = DynamicSchema> = PackAssign<
  S,
  {
    readonly increase: ColType<TFloat, true>;
    readonly rate: ColType<TFloat, true>;
    readonly dt_s: ColType<TFloat, true>;
    readonly is_reset: ColType<TBool, false>;
  }
>;

export type HistogramQuantilesSchema<
  S extends Schema = DynamicSchema,
  Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
  By extends string | readonly string[] | undefined = undefined,
> = PackAggSchema<
  S,
  KeysOf<By>,
  {
    readonly count: ColType<TFloat, false>;
  } & QuantileCols<Quantiles, "p", "">
>;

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
  readonly burnRateAlert: typeof burnRateAlert;
  readonly traceSummary: typeof traceSummary;
  readonly serviceDependencies: typeof serviceDependencies;
  readonly logSummary: typeof logSummary;
  readonly correlateLogs: typeof correlateLogs;
  readonly counterRate: typeof counterRate;
  readonly histogramQuantiles: typeof histogramQuantiles;
}

const DEFAULT_ENTRY_SPAN_KINDS: readonly string[] = /* @__PURE__ */ Object.freeze([
  "SPAN_KIND_SERVER",
  "Server",
  "SPAN_KIND_CONSUMER",
  "Consumer",
]);

function durationMsExpr(
  col: { cast(type: unknown): Expr<TFloat, boolean> },
  unit: OtelDurationUnit | undefined,
  label: string,
): Expr<TFloat, boolean> {
  return scaledMsExpr(col, unit, "ns", label);
}

const SERVICE_DEP_KEYS = [
  "on",
  "time",
  "traceId",
  "spanId",
  "parentSpanId",
  "service",
  "spanName",
  "duration",
  "durationUnit",
  "status",
  "errorCode",
  "includeSelfCalls",
  "quantiles",
  "approx",
] as const;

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

function resolveSpanKinds(val: unknown, caller: string): readonly string[] | "all" {
  if (val === "all") return "all";
  return requireStringList(val, DEFAULT_ENTRY_SPAN_KINDS, caller, "spanKind");
}

function notErrorPred(
  r: Readonly<Record<string, unknown>>,
  statusCol: string,
  errorCodes: readonly string[],
): Expr<TBool, boolean> {
  return errorStatusPred(r, statusCol, errorCodes).fillNull(false).not();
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
    return u.filter((r) => spanKindPred(r as unknown as Readonly<Record<string, unknown>>, kindCol, spanKinds));
  }
  const cols = frameColsOf(raw);
  if (cols.some((c) => c.name === kindCol)) {
    return u.filter((r) => spanKindPred(r as unknown as Readonly<Record<string, unknown>>, kindCol, spanKinds));
  }
  if (explicitSpanKind !== undefined) {
    if (cols.length > 0) requireCol(raw, kindCol, { caller, label: "spanKind" });
    return u.filter((r) => spanKindPred(r as unknown as Readonly<Record<string, unknown>>, kindCol, spanKinds));
  }
  return u;
}

// ---------------------------------------------------------------------------
// 1. Roles & duration normalization
// ---------------------------------------------------------------------------

/** Standard OpenTelemetry trace table role overlay (`eventTime`, unique `(TraceId, SpanId)` `entityKeys`, non-additive `Duration`). */
export const traceRoles: (opts?: OtelTraceColumns) => ScopedRoles<never> = /* @__PURE__ */ takes(
  "otel.traceRoles",
  "1 on time traceId spanId parentSpanId service spanName duration durationUnit status errorCode",
  (opts: OtelTraceColumns = {}): ScopedRoles<never> => {
    const timeCol = ident(resolveTimeAlias(opts.on, opts.time, "otel.traceRoles", "time") ?? "Timestamp");
    const traceIdCol = ident(opts.traceId ?? "TraceId");
    const spanIdCol = ident(opts.spanId ?? "SpanId");
    const durationCol = ident(opts.duration ?? "Duration");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "ns", "otel.traceRoles");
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
    }) as unknown as ScopedRoles<never>;
  },
);

/** Standard OpenTelemetry log table role overlay (`eventTime`, `entityKeys`). */
export const logRoles: (opts?: OtelLogColumns) => ScopedRoles<never> = /* @__PURE__ */ takes(
  "otel.logRoles",
  "1 on time traceId spanId service severityText severityNumber",
  (opts: OtelLogColumns = {}): ScopedRoles<never> => {
    const timeCol = ident(resolveTimeAlias(opts.on, opts.time, "otel.logRoles", "time") ?? "Timestamp");
    const serviceCol = ident(opts.service ?? "ServiceName");
    return Object.freeze({
      eventTime: timeCol,
      entityKeys: Object.freeze([serviceCol]),
    }) as unknown as ScopedRoles<never>;
  },
);

/** Assign a `Float64` millisecond duration column (`duration_ms` by default) from raw span `Duration` (default `ns`). */
export const withDurationMs: {
  <F extends FrameLike, const As extends string = "duration_ms">(
    frame: F,
    opts?: WithDurationMsOptions<As>,
  ): SameFrame<F, PackSingleFloat<SchemaOfFrame<F>, As>>;
  <S extends Schema = DynamicSchema, const As extends string = "duration_ms">(
    opts?: WithDurationMsOptions<As>,
  ): FrameFn<S, PackSingleFloat<S, As>>;
} = /* @__PURE__ */ dualFrame(
  "otel.withDurationMs",
  "duration durationUnit unit as",
  <S extends Schema = DynamicSchema, const As extends string = "duration_ms">(
    opts: WithDurationMsOptions<As> = {},
  ): FrameFn<S, PackSingleFloat<S, As>> => {
    if (opts.durationUnit !== undefined && opts.unit !== undefined) {
      fail("E-TYPE", "otel.withDurationMs() accepts at most one of `durationUnit` or `unit`.");
    }
    const durationCol = ident(opts.duration ?? "Duration");
    const outCol = ident(opts.as ?? "duration_ms");
    const unit = opts.durationUnit ?? opts.unit ?? "ns";
    unitScale(unit, "ns", "otel.withDurationMs");
    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.withDurationMs") as Frame<S>;
      requireCol(raw, durationCol, { numeric: true, caller: "otel.withDurationMs", label: "duration" });
      const assigned = raw
        .untyped()
        .assign((r) => ({
          [outCol]: durationMsExpr(r[durationCol]!, unit, "otel.withDurationMs"),
        }));
      return withOptionalRoles(assigned, {
        measures: Object.freeze([
          Object.freeze([
            outCol,
            nonAdditiveRole("Span duration in milliseconds is per-span latency and cannot be summed across rows.", "ms"),
          ] as const),
        ]),
      });
    }) as unknown as FrameFn<S, PackSingleFloat<S, As>>;
  },
);

// ---------------------------------------------------------------------------
// 2. Span filters
// ---------------------------------------------------------------------------

/** Filter to root spans (`ParentSpanId` is `NULL`, `""`, or `"0000000000000000"`, including NUL-padded `FixedString`). */
export const rootSpans: {
  <F extends FrameLike>(frame: F, opts?: RootSpansOptions): SameFrame<F, SchemaOfFrame<F>>;
  <S extends Schema = DynamicSchema>(opts?: RootSpansOptions): FrameFn<S, S>;
} = /* @__PURE__ */ dualFrame(
  "otel.rootSpans",
  "parentSpanId",
  <S extends Schema = DynamicSchema>(opts: RootSpansOptions = {}): FrameFn<S, S> => {
    const parentCol = ident(opts.parentSpanId ?? "ParentSpanId");
    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.rootSpans") as Frame<S>;
      requireCol(raw, parentCol, { caller: "otel.rootSpans", label: "parentSpanId" });
      return raw
        .untyped()
        .filter((r) => {
          const p = r[parentCol]!;
          const pNorm = p.cast(t.String).str.replace("\0", "");
          return p.isNull().or(pNorm.eq("")).or(pNorm.eq("0000000000000000"));
        })
        .typed<S>();
    }) as FrameFn<S, S>;
  },
);

/** Filter to error spans (`StatusCode` in `["STATUS_CODE_ERROR", "Error"]` by default). */
export const errorSpans: {
  <F extends FrameLike>(frame: F, opts?: ErrorSpansOptions): SameFrame<F, SchemaOfFrame<F>>;
  <S extends Schema = DynamicSchema>(opts?: ErrorSpansOptions): FrameFn<S, S>;
} = /* @__PURE__ */ dualFrame(
  "otel.errorSpans",
  "status errorCode",
  <S extends Schema = DynamicSchema>(opts: ErrorSpansOptions = {}): FrameFn<S, S> => {
    const statusCol = ident(opts.status ?? "StatusCode");
    const errorCodes = requireErrorCode(opts.errorCode, "otel.errorSpans");
    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.errorSpans") as Frame<S>;
      requireCol(raw, statusCol, { caller: "otel.errorSpans", label: "status" });
      return raw
        .untyped()
        .filter((r) => errorStatusPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCodes))
        .typed<S>();
    }) as FrameFn<S, S>;
  },
);

/**
 * Filter spans with `duration_ms >= thresholdMs`, attach `duration_ms`, sort slowest-first,
 * and optionally keep top-K per service (`perService`) or overall (`limit`).
 */
export const slowSpans: {
  <F extends FrameLike>(frame: F, opts: SlowSpansOptions): SameFrame<F, PackSingleFloat<SchemaOfFrame<F>, "duration_ms">>;
  <S extends Schema = DynamicSchema>(opts: SlowSpansOptions): FrameFn<S, PackSingleFloat<S, "duration_ms">>;
} = /* @__PURE__ */ dualFrame(
  "otel.slowSpans",
  "on time traceId spanId parentSpanId service spanName duration durationUnit status errorCode thresholdMs limit perService",
  <S extends Schema = DynamicSchema>(opts: SlowSpansOptions): FrameFn<S, PackSingleFloat<S, "duration_ms">> => {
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
    unitScale(unit, "ns", "otel.slowSpans");

    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.slowSpans") as Frame<S>;
      const serviceCol = resolveServiceCol(raw, opts.service, "ServiceName");
      const { traceIdCol, spanIdCol } = resolveTraceEntityCols(raw, opts.traceId, opts.spanId);
      requireCol(raw, durationCol, { numeric: true, caller: "otel.slowSpans", label: "duration" });
      requireCol(raw, traceIdCol, { caller: "otel.slowSpans", label: "traceId" });
      requireCol(raw, spanIdCol, { caller: "otel.slowSpans", label: "spanId" });
      if (opts.perService !== undefined) {
        requireCol(raw, serviceCol, { caller: "otel.slowSpans", label: "service" });
      }

      let cur = raw
        .untyped()
        .assign((r) => ({
          duration_ms: durationMsExpr(r[durationCol]!, unit, "otel.slowSpans"),
        }))
        .filter((r) => r["duration_ms"]!.cast(t.Float64).ge(opts.thresholdMs));

      if (opts.perService !== undefined) {
        cur = cur.qualify(
          rowNumber({ by: [serviceCol], orderBy: [desc("duration_ms"), asc(traceIdCol), asc(spanIdCol)] }).le(opts.perService),
        );
      }

      cur = cur.sortBy(desc("duration_ms"), asc(traceIdCol), asc(spanIdCol));
      if (opts.limit !== undefined) cur = cur.limit(opts.limit);
      return withOptionalRoles(cur, {
        measures: Object.freeze([
          Object.freeze([
            "duration_ms",
            nonAdditiveRole("Span duration in milliseconds is per-span latency and cannot be summed across rows.", "ms"),
          ] as const),
        ]),
      });
    }) as unknown as FrameFn<S, PackSingleFloat<S, "duration_ms">>;
  },
);

// ---------------------------------------------------------------------------
// 3. RED Metrics (Rate, Errors, Duration)
// ---------------------------------------------------------------------------

/**
 * Compute time-bucketed RED metrics (`requests`, `rps`, `errors`, `error_rate`, `avg_ms`, `p50_ms`, `p95_ms`, `p99_ms`)
 * grouped by `[bucket, ...by]` (default `every: "1m"`, `by: ["ServiceName"]`, filtering entry `SpanKind` spans when present).
 */
export const redMetrics: {
  <
    F extends FrameLike,
    const By extends string | readonly string[] | undefined = undefined,
    const BucketAs extends string = "bucket",
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const Service extends string | undefined = undefined,
  >(
    frame: F,
    opts?: RedMetricsOptions<By, BucketAs, Quantiles, Service>,
  ): SameFrame<F, RedMetricsSchema<SchemaOfFrame<F>, By, BucketAs, Quantiles, Service, SingleEntityKeyOfFrame<F>>>;
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const BucketAs extends string = "bucket",
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const Service extends string | undefined = undefined,
  >(
    opts?: RedMetricsOptions<By, BucketAs, Quantiles, Service>,
  ): FrameFn<S, RedMetricsSchema<S, By, BucketAs, Quantiles, Service>>;
} = /* @__PURE__ */ dualFrame(
  "otel.redMetrics",
  "on time traceId spanId parentSpanId service spanName duration durationUnit status errorCode every tz bucketAs by spanKind spanKindCol quantiles approx",
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const BucketAs extends string = "bucket",
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const Service extends string | undefined = undefined,
  >(
    opts: RedMetricsOptions<By, BucketAs, Quantiles, Service> = {},
  ): FrameFn<S, RedMetricsSchema<S, By, BucketAs, Quantiles, Service>> => {
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "otel.redMetrics", "time");
    const durationCol = ident(opts.duration ?? "Duration");
    const statusCol = ident(opts.status ?? "StatusCode");
    const errorCodes = requireErrorCode(opts.errorCode, "otel.redMetrics");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "ns", "otel.redMetrics");
    const every = opts.every ?? "1m";
    const dur = fixedDuration(every);
    const durNs = BigInt(dur.ns);
    if (durNs <= 0n) fail("E-TYPE", "otel.redMetrics({ every }) must be a positive duration.");
    const bucketSeconds = Number(durNs) / 1e9;
    const bucketCol = ident(opts.bucketAs ?? "bucket");
    const durCol = "__otel_dur_ms";
    const tz = requireTz(opts.tz, "otel.redMetrics");
    const explicitKindCol = opts.spanKindCol !== undefined ? ident(opts.spanKindCol) : undefined;
    const spanKinds = resolveSpanKinds(opts.spanKind, "otel.redMetrics");
    const { quantiles, approx } = resolveApproxQuantiles(opts.quantiles, opts.approx, [0.5, 0.95, 0.99], "otel.redMetrics", "_ms");

    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.redMetrics") as Frame<S>;
      const timeCol = resolveTimeCol(raw, explicitTime, "Timestamp");
      const timeRt = requireTemporalCol(raw, timeCol, "otel.redMetrics", "time");
      if (timeRt?.kind === "date" && durNs < DAY_NS) {
        fail("E-TYPE", `otel.redMetrics({ every: ${JSON.stringify(every)} }) requires a DateTime/DateTime64 column for sub-day buckets.`);
      }
      const serviceCol = resolveServiceCol(raw, opts.service, "ServiceName");
      const byCols = byListOf(opts.by, [serviceCol]);

      const filtered = filterSpanKindsIfPresent(raw, spanKinds, explicitKindCol, opts.spanKind, "otel.redMetrics");
      const prepared = filtered.assign((r) => ({
        [bucketCol]: floorExpr(r[timeCol]!, every, durNs, timeRt, tz),
        [durCol]: durationMsExpr(r[durationCol]!, unit, "otel.redMetrics"),
      }));

      const groupKeys = [bucketCol, ...byCols];
      const out = prepared.groupBy(groupKeys).agg((r) => {
        const isErr = errorStatusPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCodes);
        const d = r[durCol]!.cast(t.Float64);
        const reqs = count();
        const errs = count().where(isErr);
        const qObj: Record<string, C.AggValue> = {};
        for (const qc of quantiles) {
          qObj[qc.label] = approx ? d.quantile(qc.q, { approx: true }) : d.quantile(qc.q);
        }
        return {
          requests: reqs,
          rps: reqs.cast(t.Float64).div(bucketSeconds),
          errors: errs,
          error_rate: errs.cast(t.Float64).div(reqs.cast(t.Float64)),
          avg_ms: d.mean(),
          ...qObj,
        };
      });

      const measures: (readonly [string, Measure])[] = [
        ["requests", additiveRole()],
        ["errors", additiveRole()],
        ["rps", nonAdditiveRole("Throughput rate (requests/sec) cannot be summed across buckets.")],
        ["error_rate", ratioRole("errors", "requests")],
        ["avg_ms", nonAdditiveRole("Average span latency cannot be summed or averaged unweighted across buckets.", "ms")],
        ...quantiles.map((qc) =>
          [qc.label, nonAdditiveRole(`Latency quantile ${qc.label} cannot be summed or averaged across groups.`, "ms")] as const,
        ),
      ];
      return withOptionalRoles(out, { measures: Object.freeze(measures) });
    }) as unknown as FrameFn<S, RedMetricsSchema<S, By, BucketAs, Quantiles, Service>>;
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
  "1 duration targetMs durationUnit unit status errorCode",
  (opts: ApdexOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "otel.apdex() takes an options record.");
    if (opts.durationUnit !== undefined && opts.unit !== undefined) {
      fail("E-TYPE", "otel.apdex() accepts at most one of `durationUnit` or `unit`.");
    }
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
    const dMs = durationMsExpr(
      opts.duration as unknown as { cast(type: unknown): Expr<TFloat, boolean> },
      opts.durationUnit ?? opts.unit,
      "otel.apdex",
    );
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
    return satisfied.add(tolerated.mul(0.5)).div(total.nullIf(0)) as unknown as Agg<TFloat, true>;
  },
);

/**
 * Compute SLO compliance & error budget burn (`total`, `good`, `bad`, `sli`, `error_budget_remaining`, `burn_rate`,
 * plus optional latency `quantiles`) per group (default `by: ["ServiceName"]`, `objective: 0.99`, filtering entry `SpanKind` spans when present).
 */
export const sloSummary: {
  <
    F extends FrameLike,
    const By extends string | readonly string[] | undefined = undefined,
    const Quantiles extends readonly number[] | undefined = undefined,
    const Service extends string | undefined = undefined,
    const Approx extends boolean | undefined = undefined,
  >(
    frame: F,
    opts?: SloSummaryOptions<By, Quantiles, Service, Approx>,
  ): SameFrame<F, SloSummarySchema<SchemaOfFrame<F>, By, Quantiles, Service, Approx, SingleEntityKeyOfFrame<F>>>;
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const Quantiles extends readonly number[] | undefined = undefined,
    const Service extends string | undefined = undefined,
    const Approx extends boolean | undefined = undefined,
  >(
    opts?: SloSummaryOptions<By, Quantiles, Service, Approx>,
  ): FrameFn<S, SloSummarySchema<S, By, Quantiles, Service, Approx>>;
} = /* @__PURE__ */ dualFrame(
  "otel.sloSummary",
  "on time traceId spanId parentSpanId service spanName duration durationUnit status errorCode by objective maxLatencyMs spanKind spanKindCol quantiles approx",
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const Quantiles extends readonly number[] | undefined = undefined,
    const Service extends string | undefined = undefined,
    const Approx extends boolean | undefined = undefined,
  >(
    opts: SloSummaryOptions<By, Quantiles, Service, Approx> = {},
  ): FrameFn<S, SloSummarySchema<S, By, Quantiles, Service, Approx>> => {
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
    unitScale(unit, "ns", "otel.sloSummary");
    const budget = 1 - objective;
    const explicitKindCol = opts.spanKindCol !== undefined ? ident(opts.spanKindCol) : undefined;
    const spanKinds = resolveSpanKinds(opts.spanKind, "otel.sloSummary");
    const wantQuantiles = opts.quantiles !== undefined || opts.approx !== undefined;
    const { quantiles, approx } = wantQuantiles
      ? resolveApproxQuantiles(opts.quantiles, opts.approx, [0.95, 0.99], "otel.sloSummary", "_ms")
      : { quantiles: [] as readonly PackQuantileSpec[], approx: false };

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
        const qObj: Record<string, C.AggValue> = {};
        if (quantiles.length > 0) {
          const d = durExpr!.cast(t.Float64);
          for (const qc of quantiles) {
            qObj[qc.label] = approx ? d.quantile(qc.q, { approx: true }) : d.quantile(qc.q);
          }
        }
        return { total, good, bad, ...qObj };
      };

      const grouped = u.groupBy(byCols).agg((r) =>
        buildMeasures(r as unknown as Readonly<Record<string, unknown>>),
      );

      const out = grouped.assign((r) => {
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
      });

      const measures: (readonly [string, Measure])[] = [
        ["total", additiveRole()],
        ["good", additiveRole()],
        ["bad", additiveRole()],
        ["sli", ratioRole("good", "total")],
        ["burn_rate", nonAdditiveRole("SLO burn rate is a normalized error ratio and cannot be summed across groups.")],
        ["error_budget_remaining", nonAdditiveRole("Remaining error budget ratio cannot be summed across groups.")],
        ...quantiles.map((qc) =>
          [qc.label, nonAdditiveRole(`Latency quantile ${qc.label} cannot be summed or averaged across groups.`, "ms")] as const,
        ),
      ];
      return withOptionalRoles(out, { measures: Object.freeze(measures) });
    }) as unknown as FrameFn<S, SloSummarySchema<S, By, Quantiles, Service, Approx>>;
  },
);

// ---------------------------------------------------------------------------
// 4b. Multi-Window Multi-Burn-Rate SLO Alert (Google SRE)
// ---------------------------------------------------------------------------

/**
 * Multi-window multi-burn-rate SLO alert (Google SRE Workbook): computes `long_burn_rate` and
 * `short_burn_rate` over `(longWindow, shortWindow)` (defaults `"1h"` and `"5m"`, `objective: 0.999`,
 * `burnThreshold: 14.4`) and sets `is_burning = true` when both windows meet `burnThreshold`.
 */
export const burnRateAlert: {
  <
    F extends FrameLike,
    const By extends string | readonly string[] | undefined = undefined,
    const Service extends string | undefined = undefined,
  >(
    frame: F,
    opts?: BurnRateAlertOptions<By, Service>,
  ): SameFrame<F, BurnRateAlertSchema<SchemaOfFrame<F>, By, Service, SingleEntityKeyOfFrame<F>>>;
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const Service extends string | undefined = undefined,
  >(
    opts?: BurnRateAlertOptions<By, Service>,
  ): FrameFn<S, BurnRateAlertSchema<S, By, Service>>;
} = /* @__PURE__ */ dualFrame(
  "otel.burnRateAlert",
  "on time traceId spanId parentSpanId service spanName duration durationUnit status errorCode by objective longWindow shortWindow burnThreshold maxLatencyMs spanKind spanKindCol",
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const Service extends string | undefined = undefined,
  >(
    opts: BurnRateAlertOptions<By, Service> = {},
  ): FrameFn<S, BurnRateAlertSchema<S, By, Service>> => {
    const objective = opts.objective ?? 0.999;
    if (typeof objective !== "number" || !Number.isFinite(objective) || objective <= 0 || objective >= 1) {
      fail("E-TYPE", `otel.burnRateAlert({ objective }) must be strictly between 0 and 1, got ${String(objective)}.`);
    }
    const burnThreshold = opts.burnThreshold ?? 14.4;
    if (typeof burnThreshold !== "number" || !Number.isFinite(burnThreshold) || burnThreshold <= 0) {
      fail("E-TYPE", `otel.burnRateAlert({ burnThreshold }) must be a positive finite number, got ${String(burnThreshold)}.`);
    }
    if (opts.maxLatencyMs !== undefined && (typeof opts.maxLatencyMs !== "number" || !Number.isFinite(opts.maxLatencyMs) || opts.maxLatencyMs <= 0)) {
      fail("E-TYPE", `otel.burnRateAlert({ maxLatencyMs }) must be a positive finite number, got ${String(opts.maxLatencyMs)}.`);
    }
    const longWindow = opts.longWindow ?? "1h";
    const shortWindow = opts.shortWindow ?? "5m";
    const longNs = BigInt(fixedDuration(longWindow).ns);
    const shortNs = BigInt(fixedDuration(shortWindow).ns);
    if (longNs <= 0n) fail("E-TYPE", "otel.burnRateAlert({ longWindow }) must be a positive duration.");
    if (shortNs <= 0n) fail("E-TYPE", "otel.burnRateAlert({ shortWindow }) must be a positive duration.");
    if (shortNs > longNs) fail("E-TYPE", "otel.burnRateAlert({ shortWindow }) must be less than or equal to longWindow.");

    const explicitTime = resolveTimeAlias(opts.on, opts.time, "otel.burnRateAlert", "time");
    const statusCol = ident(opts.status ?? "StatusCode");
    const durationCol = ident(opts.duration ?? "Duration");
    const errorCodes = requireErrorCode(opts.errorCode, "otel.burnRateAlert");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "ns", "otel.burnRateAlert");
    const budget = 1 - objective;
    const explicitKindCol = opts.spanKindCol !== undefined ? ident(opts.spanKindCol) : undefined;
    const spanKinds = resolveSpanKinds(opts.spanKind, "otel.burnRateAlert");

    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.burnRateAlert") as Frame<S>;
      const timeCol = resolveTimeCol(raw, explicitTime, "Timestamp");
      requireTemporalCol(raw, timeCol, "otel.burnRateAlert", "time");
      requireCol(raw, statusCol, { caller: "otel.burnRateAlert", label: "status" });
      if (opts.maxLatencyMs !== undefined) {
        requireCol(raw, durationCol, { numeric: true, caller: "otel.burnRateAlert", label: "duration" });
      }
      const serviceCol =
        opts.service !== undefined
          ? ident(opts.service)
          : hasColNamed(raw, "ServiceName")
            ? "ServiceName"
            : resolveServiceCol(raw, undefined, "ServiceName");
      const byCols = byListOf(opts.by, [serviceCol]);
      for (const c of byCols) requireCol(raw, c, { caller: "otel.burnRateAlert", label: opts.by !== undefined ? "by" : "service" });
      const u = filterSpanKindsIfPresent(raw, spanKinds, explicitKindCol, opts.spanKind, "otel.burnRateAlert")
        .filter((r) => r[timeCol]!.ge(ago(longWindow) as never));

      const grouped = u.groupBy(byCols).agg((r) => {
        const isErr = errorStatusPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCodes).fillNull(false);
        const badPred =
          opts.maxLatencyMs !== undefined
            ? isErr.or(
                durationMsExpr(r[durationCol] as unknown as { cast(type: unknown): Expr<TFloat, boolean> }, unit, "otel.burnRateAlert")
                  .gt(opts.maxLatencyMs)
                  .fillNull(false),
              )
            : isErr;
        const inShort = r[timeCol]!.ge(ago(shortWindow) as never).fillNull(false);
        const longTotal = count();
        const longBad = count().where(badPred);
        const shortTotal = count().where(inShort);
        const shortBad = count().where(inShort.and(badPred));
        return {
          long_total: longTotal,
          long_bad: longBad,
          short_total: shortTotal,
          short_bad: shortBad,
        };
      });

      const out = grouped.assign((r) => {
        const longTotal = r["long_total"]!.cast(t.Float64);
        const longBad = r["long_bad"]!.cast(t.Float64);
        const shortTotal = r["short_total"]!.cast(t.Float64);
        const shortBad = r["short_bad"]!.cast(t.Float64);
        const longBurn = when([[longTotal.gt(0), longBad.div(longTotal).div(budget)]], lit(0, t.Float64));
        const shortBurn = when([[shortTotal.gt(0), shortBad.div(shortTotal).div(budget)]], lit(0, t.Float64));
        return {
          long_burn_rate: longBurn,
          short_burn_rate: shortBurn,
          is_burning: longBurn.ge(burnThreshold).and(shortBurn.ge(burnThreshold)).fillNull(false),
        };
      });

      return withOptionalRoles(out, {
        measures: Object.freeze([
          ["long_total", additiveRole()],
          ["long_bad", additiveRole()],
          ["short_total", additiveRole()],
          ["short_bad", additiveRole()],
          ["long_burn_rate", nonAdditiveRole("SLO burn rate is a normalized error ratio and cannot be summed across groups.")],
          ["short_burn_rate", nonAdditiveRole("SLO burn rate is a normalized error ratio and cannot be summed across groups.")],
        ] as const),
      });
    }) as unknown as FrameFn<S, BurnRateAlertSchema<S, By, Service>>;
  },
);

// ---------------------------------------------------------------------------
// 5. Distributed trace & service dependency graph
// ---------------------------------------------------------------------------

/**
 * Summarize spans per `TraceId`: `span_count`, `error_spans`, `services`, `root_service` (plus `root_span_name` when
 * `SpanName` is present, picked deterministically from the earliest root span via `argMin`), `trace_start`,
 * `trace_end` (`max(Timestamp + Duration)`), `max_span_ms`, `total_span_ms`, and `has_error`.
 */
export const traceSummary: {
  <
    F extends FrameLike,
    const TraceId extends string | undefined = undefined,
    const SpanName extends string | undefined = undefined,
  >(
    frame: F,
    opts?: TraceSummaryOptions<TraceId, SpanName>,
  ): SameFrame<F, TraceSummarySchema<SchemaOfFrame<F>, TraceId, SpanName, EntityKeysOfFrame<F>>>;
  <
    S extends Schema = DynamicSchema,
    const TraceId extends string | undefined = undefined,
    const SpanName extends string | undefined = undefined,
  >(
    opts?: TraceSummaryOptions<TraceId, SpanName>,
  ): FrameFn<S, TraceSummarySchema<S, TraceId, SpanName>>;
} = /* @__PURE__ */ dualFrame(
  "otel.traceSummary",
  "on time traceId spanId parentSpanId service spanName duration durationUnit status errorCode",
  <
    S extends Schema = DynamicSchema,
    const TraceId extends string | undefined = undefined,
    const SpanName extends string | undefined = undefined,
  >(
    opts: TraceSummaryOptions<TraceId, SpanName> = {},
  ): FrameFn<S, TraceSummarySchema<S, TraceId, SpanName>> => {
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "otel.traceSummary", "time");
    const durationCol = ident(opts.duration ?? "Duration");
    const statusCol = ident(opts.status ?? "StatusCode");
    const errorCodes = requireErrorCode(opts.errorCode, "otel.traceSummary");
    const unit = opts.durationUnit ?? "ns";
    unitScale(unit, "ns", "otel.traceSummary");
    const durCol = "__otel_dur_ms";
    const durNsCol = "__otel_dur_ns";
    const endNsCol = "__otel_trace_end_ns";
    const nonRootCol = "__otel_non_root";

    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.traceSummary") as Frame<S>;
      const timeCol = resolveTimeCol(raw, explicitTime, "Timestamp");
      const timeRt = requireTemporalCol(raw, timeCol, "otel.traceSummary", "time");
      const { traceIdCol, spanIdCol: resolvedSpanId } = resolveTraceEntityCols(raw, opts.traceId, opts.spanId);
      const serviceCol = resolveServiceCol(raw, opts.service, "ServiceName");
      requireCol(raw, durationCol, { numeric: true, caller: "otel.traceSummary", label: "duration" });
      requireCol(raw, statusCol, { caller: "otel.traceSummary", label: "status" });
      const parentSpanIdCol = optionalCol(raw, opts.parentSpanId, "ParentSpanId", {
        caller: "otel.traceSummary",
        label: "parentSpanId",
      });
      const spanIdCol = optionalCol(raw, opts.spanId, resolvedSpanId, {
        caller: "otel.traceSummary",
        label: "spanId",
      });
      const spanNameCol = optionalCol(raw, opts.spanName, "SpanName", {
        caller: "otel.traceSummary",
        label: "spanName",
      });

      const rawTimeText = timeRt?.text ?? "DateTime64(9, 'UTC')";
      const baseTimeText =
        rawTimeText.startsWith("Nullable(") && rawTimeText.endsWith(")")
          ? rawTimeText.slice(9, -1)
          : rawTimeText;
      const dt64m = /^DateTime64\(\s*(\d+)(?:\s*,\s*'([^']*)')?\s*\)$/.exec(baseTimeText);
      const dtm = /^DateTime(?:\(\s*'([^']*)'\s*\))?$/.exec(baseTimeText);
      const targetTimeSpec = (
        dt64m
          ? (dt64m[2] !== undefined ? t.DateTime64(Number(dt64m[1]) as 3, dt64m[2]) : t.DateTime64(Number(dt64m[1]) as 3))
          : dtm
            ? (dtm[1] !== undefined ? t.DateTime(dtm[1]) : t.DateTime())
            : t.DateTime64(9, "UTC")
      ) as unknown as C.TypeSpec<TTime, false>;

      const durIsInt = frameColsOf(raw).find((c) => c.name === durationCol)?.rt.kind === "int";
      const staged = raw.untyped().assign((r) => {
        const dRaw = r[durationCol]!;
        const durNs = durIsInt
          ? unit === "ns"
            ? dRaw.cast(t.Int64).fillNull(0n)
            : unit === "us"
              ? dRaw.cast(t.Int64).fillNull(0n).mul(1_000n)
              : unit === "ms"
                ? dRaw.cast(t.Int64).fillNull(0n).mul(1_000_000n)
                : dRaw.cast(t.Int64).fillNull(0n).mul(1_000_000_000n)
          : dRaw
              .cast(t.Float64)
              .finiteOrNull()
              .fillNull(0)
              .mul(unit === "ns" ? 1 : unit === "us" ? 1e3 : unit === "ms" ? 1e6 : 1e9)
              .round(0)
              .cast(t.Int64);
        const rec: Record<string, C.RowValue> = {
          [durCol]: durationMsExpr(dRaw, unit, "otel.traceSummary"),
          [durNsCol]: durNs,
        };
        if (parentSpanIdCol !== undefined) {
          const pStr = r[parentSpanIdCol]!.cast(t.String).fillNull("").str.replace("\0", "");
          rec[nonRootCol] = when([[pStr.eq("").or(pStr.eq("0000000000000000")), lit(0, t.UInt8)]], lit(1, t.UInt8));
        }
        return rec;
      });

      const grouped = staged.groupBy(traceIdCol).agg((r) => {
        const isErr = errorStatusPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCodes);
        const d = r[durCol]!.cast(t.Float64);
        const errs = count().where(isErr);
        const tieKey = spanIdCol !== undefined ? r[spanIdCol]! : r[serviceCol]!;
        const rootOrder =
          parentSpanIdCol !== undefined
            ? [r[nonRootCol]!, r[timeCol]!, tieKey]
            : [r[timeCol]!, tieKey];
        const endNsExpr = (r[timeCol]! as unknown as { dt: { toUnixTimestamp(u: string): Expr<TInt, boolean> } }).dt
          .toUnixTimestamp("ns")
          .add(r[durNsCol]!.cast(t.Int64));
        return {
          span_count: count(),
          error_spans: errs,
          services: r[serviceCol]!.nunique(),
          root_service: r[serviceCol]!.cast(t.String).argMin(rootOrder as never),
          ...(spanNameCol !== undefined
            ? { root_span_name: r[spanNameCol]!.cast(t.String).argMin(rootOrder as never) }
            : {}),
          trace_start: r[timeCol]!.min(),
          [endNsCol]: endNsExpr.max(),
          max_span_ms: d.max(),
          total_span_ms: d.sum(),
          has_error: errs.gt(0).fillNull(false),
        };
      });

      const out = grouped
        .assign((r) => {
          const endNs = r[endNsCol]!.cast(t.Int64);
          const days = endNs.floordiv(DAY_NS);
          const rem = endNs.mod(DAY_NS);
          const dateStr = lit(new Date(0), t.DateTime64(0, "UTC"))
            .addDays(days as never, { tz: "UTC" })
            .dt.format("%Y-%m-%d", { tz: "UTC" });
          const p2 = (x: Expr<TInt, boolean>) => x.add(100n).cast(t.String).str.slice(2);
          const hh = p2(rem.floordiv(3_600_000_000_000n) as never);
          const mm = p2(rem.mod(3_600_000_000_000n).floordiv(60_000_000_000n) as never);
          const ss = p2(rem.mod(60_000_000_000n).floordiv(1_000_000_000n) as never);
          const sub = rem.mod(1_000_000_000n).add(1_000_000_000n).cast(t.String).str.slice(2);
          const iso = dateStr.str.concat("T", hh, ":", mm, ":", ss, ".", sub, "Z");
          return {
            trace_end: when(
              [[r[endNsCol]!.notNull(), iso.dt.parse({ type: targetTimeSpec })]],
              lit(null, t.Nullable(targetTimeSpec)),
            ),
          };
        })
        .drop(endNsCol);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          ["span_count", additiveRole()],
          ["error_spans", additiveRole()],
          ["services", nonAdditiveRole("Distinct service count per trace cannot be summed across overlapping slices.")],
          ["max_span_ms", nonAdditiveRole("Per-trace max span duration cannot be summed across traces.", "ms")],
          ["total_span_ms", additiveRole({ unit: "ms" })],
        ] as const),
      });
    }) as unknown as FrameFn<S, TraceSummarySchema<S, TraceId, SpanName>>;
  },
);

function buildServiceDependencies<const Quantiles extends readonly number[] = readonly [0.95]>(
  spans: AnyFrame,
  opts: ServiceDependenciesOptions<Quantiles> = {},
): Frame<ServiceDependenciesSchema<Quantiles>> {
  requireFrame(spans, "otel.serviceDependencies", "spans");
  const { traceIdCol, spanIdCol } = resolveTraceEntityCols(spans, opts.traceId, opts.spanId);
  const parentSpanIdCol = ident(opts.parentSpanId ?? "ParentSpanId");
  const serviceCol = resolveServiceCol(spans, opts.service, "ServiceName");
  const durationCol = ident(opts.duration ?? "Duration");
  const statusCol = ident(opts.status ?? "StatusCode");
  const errorCodes = requireErrorCode(opts.errorCode, "otel.serviceDependencies");
  const unit = opts.durationUnit ?? "ns";
  unitScale(unit, "ns", "otel.serviceDependencies");
  const includeSelfCalls = requireBool(opts.includeSelfCalls, false, "otel.serviceDependencies", "includeSelfCalls");
  const { quantiles, approx } = resolveApproxQuantiles(opts.quantiles, opts.approx, [0.95], "otel.serviceDependencies", "_ms");

  const base = (spans as Frame<DynamicSchema>).untyped();
  const children = base
    .filter((r) => r[parentSpanIdCol]!.notNull().and(r[parentSpanIdCol]!.cast(t.String).ne("")))
    .select((r) => ({
      __trace_id: r[traceIdCol]!,
      __parent_id: r[parentSpanIdCol]!,
      callee: r[serviceCol]!,
      __status: r[statusCol]!,
      __dur_ms: durationMsExpr(r[durationCol]!, unit, "otel.serviceDependencies"),
    }));

  const parents = base.select((r) => ({
    __trace_id: r[traceIdCol]!,
    __parent_id: r[spanIdCol]!,
    caller: r[serviceCol]!,
  }));

  let edges = children.join(parents, {
    on: ["__trace_id", "__parent_id"],
    how: "inner",
  });

  if (!includeSelfCalls) {
    edges = edges.filter((r) => r["caller"]!.ne(r["callee"]!));
  }

  const out = edges.groupBy(["caller", "callee"]).agg((r) => {
    const isErr = errorStatusPred(r as unknown as Readonly<Record<string, unknown>>, "__status", errorCodes);
    const calls = count();
    const errs = count().where(isErr);
    const d = r["__dur_ms"]!.cast(t.Float64);
    const qObj: Record<string, C.AggValue> = {};
    for (const qc of quantiles) {
      qObj[qc.label] = approx ? d.quantile(qc.q, { approx: true }) : d.quantile(qc.q);
    }
    return {
      calls,
      errors: errs,
      error_rate: errs.cast(t.Float64).div(calls.cast(t.Float64)),
      avg_ms: d.mean(),
      ...qObj,
    };
  });

  const measures: (readonly [string, Measure])[] = [
    ["calls", additiveRole()],
    ["errors", additiveRole()],
    ["error_rate", ratioRole("errors", "calls")],
    ["avg_ms", nonAdditiveRole("Average edge latency cannot be summed or averaged unweighted across edges.", "ms")],
    ...quantiles.map((qc) =>
      [qc.label, nonAdditiveRole(`Edge latency quantile ${qc.label} cannot be summed or averaged across groups.`, "ms")] as const,
    ),
  ];
  return withOptionalRoles(out, { measures: Object.freeze(measures) }) as unknown as Frame<ServiceDependenciesSchema<Quantiles>>;
}

export interface ServiceDependenciesFn {
  <F extends FrameLike, const Quantiles extends readonly number[] = readonly [0.95]>(
    spans: F,
    opts?: ServiceDependenciesOptions<Quantiles>,
  ): SameFrame<F, ServiceDependenciesSchema<Quantiles>>;
  <const Quantiles extends readonly number[] = readonly [0.95]>(
    opts?: ServiceDependenciesOptions<Quantiles>,
  ): <S extends Schema>(spans: Frame<S>) => Frame<ServiceDependenciesSchema<Quantiles>>;
}

/**
 * Derive a service-to-service dependency graph (`caller`, `callee`, `calls`, `errors`, `error_rate`, `avg_ms`, `p95_ms`)
 * by joining child spans (`ParentSpanId != ''`) to parent spans on `(TraceId, ParentSpanId == SpanId)`.
 * Supports both direct `otel.serviceDependencies(spans, opts?)` and curried `spans.pipe(otel.serviceDependencies(opts?))` (decisions 0190, 0220).
 */
export const serviceDependencies: ServiceDependenciesFn = /* @__PURE__ */ takes(
  "otel.serviceDependencies",
  "2 on time traceId spanId parentSpanId service spanName duration durationUnit status errorCode includeSelfCalls quantiles approx",
  ((...args: unknown[]): unknown => {
    if (args.length === 0) {
      return (frame: AnyFrame) => buildServiceDependencies(frame, {});
    }
    if (args.length === 1) {
      const first = args[0];
      if (isFrameLike(first)) return buildServiceDependencies(first, {});
      if (first === undefined || isPlainRecord(first)) {
        const opts = given(first, "otel.serviceDependencies", ...SERVICE_DEP_KEYS) as ServiceDependenciesOptions;
        // Eagerly validate option values on curried construction.
        requireErrorCode(opts.errorCode, "otel.serviceDependencies");
        unitScale(opts.durationUnit ?? "ns", "ns", "otel.serviceDependencies");
        requireBool(opts.includeSelfCalls, false, "otel.serviceDependencies", "includeSelfCalls");
        resolveApproxQuantiles(opts.quantiles, opts.approx, [0.95], "otel.serviceDependencies", "_ms");
        return (frame: AnyFrame) => buildServiceDependencies(frame, opts);
      }
      requireFrame(first, "otel.serviceDependencies", "spans");
    }
    return buildServiceDependencies(args[0] as AnyFrame, (args[1] ?? {}) as ServiceDependenciesOptions);
  }) as (...args: never[]) => unknown,
) as unknown as ServiceDependenciesFn;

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
export const logSummary: {
  <
    F extends FrameLike,
    const By extends string | readonly string[] | undefined = undefined,
    const BucketAs extends string = "bucket",
    const Service extends string | undefined = undefined,
  >(
    frame: F,
    opts?: LogSummaryOptions<By, BucketAs, Service>,
  ): SameFrame<F, LogSummarySchema<SchemaOfFrame<F>, By, BucketAs, Service, SingleEntityKeyOfFrame<F>>>;
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const BucketAs extends string = "bucket",
    const Service extends string | undefined = undefined,
  >(
    opts?: LogSummaryOptions<By, BucketAs, Service>,
  ): FrameFn<S, LogSummarySchema<S, By, BucketAs, Service>>;
} = /* @__PURE__ */ dualFrame(
  "otel.logSummary",
  "on time traceId spanId service severityText severityNumber every tz bucketAs by",
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const BucketAs extends string = "bucket",
    const Service extends string | undefined = undefined,
  >(
    opts: LogSummaryOptions<By, BucketAs, Service> = {},
  ): FrameFn<S, LogSummarySchema<S, By, BucketAs, Service>> => {
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "otel.logSummary", "time");
    const sevNumCol = opts.severityText && !opts.severityNumber ? undefined : ident(opts.severityNumber ?? "SeverityNumber");
    const sevTextCol = opts.severityText ? ident(opts.severityText) : undefined;
    const every = opts.every ?? "1m";
    const dur = fixedDuration(every);
    const durNs = BigInt(dur.ns);
    if (durNs <= 0n) fail("E-TYPE", "otel.logSummary({ every }) must be a positive duration.");
    const bucketCol = ident(opts.bucketAs ?? "bucket");
    const tz = requireTz(opts.tz, "otel.logSummary");

    return ((frame: Frame<S>) => {
      const raw = requireFrame(frame, "otel.logSummary") as Frame<S>;
      const timeCol = resolveTimeCol(raw, explicitTime, "Timestamp");
      const timeRt = requireTemporalCol(raw, timeCol, "otel.logSummary", "time");
      if (timeRt?.kind === "date" && durNs < DAY_NS) {
        fail("E-TYPE", `otel.logSummary({ every: ${JSON.stringify(every)} }) requires a DateTime/DateTime64 column for sub-day buckets.`);
      }
      const serviceCol = resolveServiceCol(raw, opts.service, "ServiceName");
      const byCols = byListOf(opts.by, [serviceCol]);

      const prepared = raw.untyped().assign((r) => ({
        [bucketCol]: floorExpr(r[timeCol]!, every, durNs, timeRt, tz),
      }));

      const groupKeys = [bucketCol, ...byCols];
      const out = prepared.groupBy(groupKeys).agg((r) => {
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
      });

      return withOptionalRoles(out, {
        measures: Object.freeze([
          ["total_logs", additiveRole()],
          ["error_logs", additiveRole()],
          ["warn_logs", additiveRole()],
          ["error_rate", ratioRole("error_logs", "total_logs")],
        ] as const),
      });
    }) as unknown as FrameFn<S, LogSummarySchema<S, By, BucketAs, Service>>;
  },
);

const CORRELATE_LOGS_KEYS = [
  "bySpan",
  "traceId",
  "spanId",
  "severityNumber",
  "severityText",
  "logTraceId",
  "logSpanId",
] as const;

function validateCorrelateLogsOptions(opts: CorrelateLogsOptions): void {
  requireBool(opts.bySpan, false, "otel.correlateLogs", "bySpan");
  if (opts.traceId !== undefined) ident(opts.traceId);
  if (opts.spanId !== undefined) ident(opts.spanId);
  if (opts.severityNumber !== undefined) ident(opts.severityNumber);
  if (opts.severityText !== undefined) ident(opts.severityText);
  if (opts.logTraceId !== undefined) ident(opts.logTraceId);
  if (opts.logSpanId !== undefined) ident(opts.logSpanId);
}

function buildCorrelateLogs<F extends FrameLike>(
  spans: F,
  logs: MatchingFrame<F>,
  opts: CorrelateLogsOptions = {},
): SameFrame<F, CorrelateLogsSchema<SchemaOfFrame<F>>> {
  const spansFrame = requireFrame(spans, "otel.correlateLogs", "spans");
  const logsFrameArg = requireFrame(logs, "otel.correlateLogs", "logs");
  const bySpan = requireBool(opts.bySpan, false, "otel.correlateLogs", "bySpan");
  const { traceIdCol: spanTraceCol, spanIdCol } = resolveTraceEntityCols(spansFrame, opts.traceId, opts.spanId);
  const logTraceCol = opts.logTraceId !== undefined ? ident(opts.logTraceId) : spanTraceCol;
  const logSpanCol = opts.logSpanId !== undefined ? ident(opts.logSpanId) : spanIdCol;
  const sevNumCol = opts.severityText && !opts.severityNumber ? undefined : ident(opts.severityNumber ?? "SeverityNumber");
  const sevTextCol = opts.severityText ? ident(opts.severityText) : undefined;

  const logsFrame = logsFrameArg.untyped();
  const renamedLogs = logsFrame.select((r) => ({
    [spanTraceCol]: r[logTraceCol]!,
    ...(bySpan ? { [spanIdCol]: r[logSpanCol]! } : {}),
    ...(sevNumCol ? { __sev_num: r[sevNumCol]! } : {}),
    ...(sevTextCol ? { __sev_txt: r[sevTextCol]! } : {}),
  }));

  const joinKeys = bySpan ? [spanTraceCol, spanIdCol] : [spanTraceCol];
  const logAgg = renamedLogs.groupBy(joinKeys).agg((r) => {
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
  });

  const joined = spansFrame
    .untyped()
    .join(logAgg, { on: joinKeys, how: "left" })
    .assign((r) => ({
      log_count: r["__log_count"]!.fillNull(0),
      error_log_count: r["__error_log_count"]!.fillNull(0),
      warn_log_count: r["__warn_log_count"]!.fillNull(0),
    }))
    .drop("__log_count", "__error_log_count", "__warn_log_count");

  const logCountMeasure = bySpan
    ? additiveRole()
    : nonAdditiveRole("Trace-level log counts attached per span would double-count if summed across spans of the same trace.");
  return withOptionalRoles(joined, {
    measures: Object.freeze([
      ["log_count", logCountMeasure],
      ["error_log_count", logCountMeasure],
      ["warn_log_count", logCountMeasure],
    ] as const),
  }) as unknown as SameFrame<F, CorrelateLogsSchema<SchemaOfFrame<F>>>;
}

export interface CorrelateLogsFn {
  <F extends FrameLike>(
    spans: F,
    logs: MatchingFrame<F>,
    opts?: CorrelateLogsOptions,
  ): SameFrame<F, CorrelateLogsSchema<SchemaOfFrame<F>>>;
  <R extends FrameLike>(
    logs: R,
    opts?: CorrelateLogsOptions,
  ): R extends { readonly sql: unknown }
    ? <S extends Schema>(spans: Frame<S>) => Frame<CorrelateLogsSchema<S>>
    : <S extends Schema>(spans: LocalFrame<S>) => LocalFrame<CorrelateLogsSchema<S>>;
}

/**
 * Correlate OpenTelemetry `spans` with `logs` by aggregating log counts per `TraceId` (or `(TraceId, SpanId)` when `bySpan: true`)
 * and left-joining `log_count`, `error_log_count`, and `warn_log_count` onto `spans` with `0` defaults.
 * Supports both direct `otel.correlateLogs(spans, logs, opts?)` and curried `spans.pipe(otel.correlateLogs(logs, opts?))` (decision 0228).
 */
export const correlateLogs: CorrelateLogsFn = /* @__PURE__ */ takes(
  "otel.correlateLogs",
  "3 bySpan traceId spanId severityNumber severityText logTraceId logSpanId",
  ((...args: unknown[]): unknown => {
    if (args.length === 0) {
      requireFrame(undefined, "otel.correlateLogs", "spans");
    }
    if (args.length === 1) {
      const logs = requireFrame(args[0], "otel.correlateLogs", "logs");
      return (spans: AnyFrame) => buildCorrelateLogs(spans, logs, {});
    }
    if (args.length === 2) {
      if (isFrameLike(args[1])) {
        return buildCorrelateLogs(args[0] as AnyFrame, args[1], {});
      }
      if (args[1] === undefined || isPlainRecord(args[1])) {
        const logs = requireFrame(args[0], "otel.correlateLogs", "logs");
        const opts = given(args[1], "otel.correlateLogs", ...CORRELATE_LOGS_KEYS) as CorrelateLogsOptions;
        validateCorrelateLogsOptions(opts);
        return (spans: AnyFrame) => buildCorrelateLogs(spans, logs, opts);
      }
      requireFrame(args[1], "otel.correlateLogs", "logs");
    }
    return buildCorrelateLogs(args[0] as AnyFrame, args[1] as AnyFrame, (args[2] ?? {}) as CorrelateLogsOptions);
  }) as (...args: never[]) => unknown,
) as unknown as CorrelateLogsFn;

// ---------------------------------------------------------------------------
// 7. Cumulative OTel Counter Rate & Explicit-Bounds Histogram Quantiles (ADR 0240)
// ---------------------------------------------------------------------------

const RATE_SCALE: Readonly<Record<"second" | "minute" | "hour", number>> = /* @__PURE__ */ Object.freeze({
  second: 1,
  minute: 60,
  hour: 3600,
});

/**
 * Compute monotonic reset-aware PromQL-style `increase`, `rate`, `dt_s`, and `is_reset` over cumulative OTel counters.
 * When `current < previous`, treats the counter as having reset to `0` (`increase = current`, `is_reset = true`).
 * Supports both direct `otel.counterRate(frame, opts?)` and curried `frame.pipe(otel.counterRate(opts?))`.
 */
export const counterRate: {
  <F extends FrameLike>(frame: F, opts?: CounterRateOptions): SameFrame<F, CounterRateSchema<SchemaOfFrame<F>>>;
  <S extends Schema = DynamicSchema>(opts?: CounterRateOptions): FrameFn<S, CounterRateSchema<S>>;
} = /* @__PURE__ */ dualFrame(
  "otel.counterRate",
  "value on time by per startTimeCol",
  <S extends Schema = DynamicSchema>(opts: CounterRateOptions = {}): FrameFn<S, CounterRateSchema<S>> => {
    const valCol = ident(opts.value ?? "value");
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "otel.counterRate", "time");
    const startTimeCol = opts.startTimeCol !== undefined ? ident(opts.startTimeCol) : undefined;
    const per = opts.per ?? "second";
    if (!(per in RATE_SCALE)) {
      fail("E-TYPE", `otel.counterRate({ per }) must be "second", "minute", or "hour", got ${JSON.stringify(per)}.`);
    }
    const scale = RATE_SCALE[per];
    const explicitBy = opts.by !== undefined ? byListOf(opts.by) : undefined;

    return ((frame: Frame<S>) => {
      requireFrame(frame, "otel.counterRate");
      const timeCol = resolveTimeCol(frame, explicitTime, "timestamp");
      requireCol(frame, valCol, { numeric: true, caller: "otel.counterRate", label: "value" });
      requireCol(frame, timeCol, { caller: "otel.counterRate", label: "time" });
      if (startTimeCol !== undefined) {
        requireCol(frame, startTimeCol, { caller: "otel.counterRate", label: "startTimeCol" });
      }
      const byCols = explicitBy ?? nonInferredEntityKeys(frame) ?? [];
      for (const c of byCols) requireCol(frame, c, { caller: "otel.counterRate", label: "by" });
      const timeRt = frameColsOf(frame).find((c) => c.name === timeCol)?.rt;
      const isDate = timeRt?.kind === "date";
      const isTime = timeRt?.kind === "time";
      const win = { ...(byCols.length ? { by: byCols } : {}), orderBy: resolveOrderSpec(frame, timeCol).map((c) => asc(c)) };

      const prevValTmp = "__otel_cr_prev_v";
      const prevTsTmp = "__otel_cr_prev_t";
      const prevStartTmp = "__otel_cr_prev_s";
      const nullF64 = lit(null, t.Nullable(t.Float64));

      const dropCols = [prevValTmp, prevTsTmp];
      if (startTimeCol !== undefined) dropCols.push(prevStartTmp);

      const staged = (frame as Frame<S>).untyped()
        .assign((r) => {
          const rec: Record<string, C.RowValue> = {
            [prevValTmp]: r[valCol]!.cast(t.Float64).shift(1, win),
            [prevTsTmp]: r[timeCol]!.shift(1, win),
          };
          if (startTimeCol !== undefined) {
            rec[prevStartTmp] = r[startTimeCol]!.shift(1, win);
          }
          return rec;
        })
        .assign((r) => {
          const cur = r[valCol]!.cast(t.Float64);
          const prev = r[prevValTmp]!.cast(t.Float64);
          const curT = r[timeCol]!;
          const prevT = r[prevTsTmp]!;
          let resetCond = cur.lt(prev);
          if (startTimeCol !== undefined) {
            const curS = r[startTimeCol]!;
            const prevS = r[prevStartTmp]!;
            resetCond = resetCond.or(prevS.notNull().and(curS.ne(prevS)));
          }
          const isReset = cur.notNull().and(prev.notNull()).and(resetCond).fillNull(false);
          const increase = when(
            [
              [cur.isNull().or(prev.isNull()), nullF64],
              [isReset, cur],
            ],
            cur.sub(prev),
          );
          const dtS = isDate
            ? when(
                [[curT.isNull().or(prevT.isNull()), nullF64]],
                (curT as unknown as { dt: { diff(o: unknown, u: string): Expr<TFloat, boolean> } }).dt
                  .diff(prevT, "d")
                  .cast(t.Float64)
                  .mul(86400),
              )
            : isTime
              ? when(
                  [[curT.isNull().or(prevT.isNull()), nullF64]],
                  (curT as unknown as { dt: { diff(o: unknown, u: string): Expr<TFloat, boolean> } }).dt
                    .diff(prevT, "ns")
                    .cast(t.Float64)
                    .div(1e9),
                )
              : when([[curT.isNull().or(prevT.isNull()), nullF64]], curT.cast(t.Float64).sub(prevT.cast(t.Float64)));
          return {
            is_reset: isReset,
            increase,
            dt_s: dtS,
          };
        })
        .assign((r) => {
          const inc = r["increase"]!.cast(t.Float64);
          const dt = r["dt_s"]!.cast(t.Float64);
          return {
            rate: when(
              [[inc.notNull().and(dt.notNull()).and(dt.gt(0)), inc.div(dt).mul(scale)]],
              nullF64,
            ),
          };
        })
        .drop(...dropCols);

      return withOptionalRoles(staged, {
        measures: Object.freeze([
          Object.freeze(["increase", additiveRole()] as const),
          Object.freeze(["rate", nonAdditiveRole("Counter rate cannot be summed across uneven intervals.")] as const),
          Object.freeze(["dt_s", nonAdditiveRole("Interval duration is not additive across series.", "s")] as const),
        ]),
      }) as unknown as Frame<CounterRateSchema<S>>;
    }) as unknown as FrameFn<S, CounterRateSchema<S>>;
  },
);

function parseHistogramQuantiles(raw: readonly number[] | undefined): readonly PackQuantileSpec[] {
  const qs = raw ?? [0.5, 0.95, 0.99];
  if (!Array.isArray(qs) || qs.length === 0) {
    fail("E-TYPE", "otel.histogramQuantiles({ quantiles }) must be a non-empty array of numbers in (0, 1].");
  }
  const seen = new Set<string>();
  const out: PackQuantileSpec[] = [];
  for (const q of qs) {
    if (typeof q !== "number" || !Number.isFinite(q) || q <= 0 || q > 1) {
      fail("E-TYPE", `otel.histogramQuantiles() quantile must be in (0, 1], got ${String(q)}.`);
    }
    const label = formatPctLabel(q);
    if (seen.has(label)) fail("E-TYPE", `Duplicate quantile ${String(q)} in otel.histogramQuantiles().`);
    seen.add(label);
    out.push({ q, label });
  }
  return out;
}

function interpExpr(
  lower: Expr<TFloat, boolean>,
  upper: Expr<TFloat, boolean>,
  prevCum: Expr<TFloat, boolean>,
  bucketCount: Expr<TFloat, boolean>,
  target: Expr<TFloat, boolean>,
  mode: "linear" | "exponential",
): Expr<TFloat, boolean> {
  const safeCnt = bucketCount.nullIf(0);
  const frac = target.sub(prevCum).div(safeCnt);
  const linear = lower.add(upper.sub(lower).mul(frac));
  const finiteVal = mode === "exponential"
    ? when(
        [[bucketCount.gt(0).and(lower.gt(0)).and(upper.gt(0)), lower.mul(upper.div(lower).pow(frac))]],
        when([[bucketCount.gt(0), linear]], lower),
      )
    : when([[bucketCount.gt(0), linear]], lower);
  return when([[upper.isFinite(), finiteVal]], lower);
}

/**
 * Compute linear or exponential quantile estimates from explicit-bounds OTel histograms.
 * Supports both wide OTel array histograms (`explicit_bounds`, `bucket_counts`, optionally with static `bounds`)
 * and Prometheus-style long row-per-bucket histograms (when `le` is provided; set `cumulative: true` for cumulative counts).
 * Zero `fn.*` escape hatches; round-trips through `loadPlan({ mode: "safe" })` with empty `allowFunctions`.
 */
export const histogramQuantiles: {
  <
    F extends FrameLike,
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const By extends string | readonly string[] | undefined = undefined,
  >(
    frame: F,
    opts?: HistogramQuantilesOptions<Quantiles, By>,
  ): SameFrame<F, HistogramQuantilesSchema<SchemaOfFrame<F>, Quantiles, By>>;
  <
    S extends Schema = DynamicSchema,
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const By extends string | readonly string[] | undefined = undefined,
  >(
    opts?: HistogramQuantilesOptions<Quantiles, By>,
  ): FrameFn<S, HistogramQuantilesSchema<S, Quantiles, By>>;
} = /* @__PURE__ */ dualFrame(
  "otel.histogramQuantiles",
  "boundsCol countsCol bounds le countCol cumulative minBound mode maxBuckets quantiles by",
  <
    S extends Schema = DynamicSchema,
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const By extends string | readonly string[] | undefined = undefined,
  >(
    opts: HistogramQuantilesOptions<Quantiles, By> = {},
  ): FrameFn<S, HistogramQuantilesSchema<S, Quantiles, By>> => {
    const mode = opts.mode ?? "linear";
    if (mode !== "linear" && mode !== "exponential") {
      fail("E-TYPE", `otel.histogramQuantiles({ mode }) must be "linear" or "exponential", got ${JSON.stringify(mode)}.`);
    }
    const minBound = opts.minBound ?? 0;
    if (typeof minBound !== "number" || !Number.isFinite(minBound)) {
      fail("E-TYPE", `otel.histogramQuantiles({ minBound }) must be a finite number, got ${String(minBound)}.`);
    }
    const maxBuckets = opts.maxBuckets ?? 16;
    if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1 || maxBuckets > 64) {
      fail("E-TYPE", `otel.histogramQuantiles({ maxBuckets }) must be an integer in [1, 64], got ${String(maxBuckets)}.`);
    }
    const cumulative = requireBool(opts.cumulative, false, "otel.histogramQuantiles", "cumulative");
    const quantiles = parseHistogramQuantiles(opts.quantiles);
    const byCols = byListOf(opts.by);
    const staticBounds = opts.bounds;
    if (staticBounds !== undefined) {
      if (!Array.isArray(staticBounds) || staticBounds.length === 0) {
        fail("E-TYPE", "otel.histogramQuantiles({ bounds }) must be a non-empty ascending array of finite numbers.");
      }
      for (let i = 0; i < staticBounds.length; i++) {
        const b = staticBounds[i]!;
        if (typeof b !== "number" || !Number.isFinite(b) || (i > 0 && b <= staticBounds[i - 1]!)) {
          fail("E-TYPE", "otel.histogramQuantiles({ bounds }) must be strictly ascending finite numbers.");
        }
      }
    }
    const leCol = opts.le !== undefined ? ident(opts.le) : undefined;
    const longCountCol = ident(opts.countCol ?? "count");
    const boundsCol = ident(opts.boundsCol ?? "explicit_bounds");
    const countsCol = ident(opts.countsCol ?? "bucket_counts");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "otel.histogramQuantiles");
      for (const c of byCols) requireCol(frame, c, { caller: "otel.histogramQuantiles", label: "by" });
      const nullF64 = lit(null, t.Nullable(t.Float64));
      const zeroF64 = lit(0, t.Float64);

      if (leCol !== undefined) {
        requireCol(frame, leCol, { numeric: true, caller: "otel.histogramQuantiles", label: "le" });
        requireCol(frame, longCountCol, { numeric: true, caller: "otel.histogramQuantiles", label: "countCol" });
        const grpKeys = [...byCols, leCol];
        const win = { ...(byCols.length ? { by: byCols } : {}), orderBy: [asc(leCol)] };
        const baseLong = (frame as Frame<S>).untyped().filter((r) => r[leCol]!.notNull());
        const withBucketCnt = cumulative
          ? baseLong
              .groupBy(grpKeys)
              .agg((r) => ({ __hq_raw_cum: r[longCountCol]!.cast(t.Float64).sum() }))
              .assign((r) => ({
                __hq_prev_raw: r["__hq_raw_cum"]!.cast(t.Float64).shift(1, win).fillNull(0),
              }))
              .assign((r) => {
                const rawCum = r["__hq_raw_cum"]!.cast(t.Float64);
                const prevRaw = r["__hq_prev_raw"]!.cast(t.Float64);
                return {
                  __hq_cnt: when([[rawCum.ge(prevRaw), rawCum.sub(prevRaw)]], zeroF64),
                };
              })
          : baseLong
              .groupBy(grpKeys)
              .agg((r) => ({ __hq_cnt: r[longCountCol]!.cast(t.Float64).sum() }));
        const byBucket = withBucketCnt.assign((r) => ({
          __hq_cum: r["__hq_cnt"]!.cast(t.Float64).sum().cum(win),
          __hq_prev_cum: r["__hq_cnt"]!.cast(t.Float64).sum().cum(win).sub(r["__hq_cnt"]!.cast(t.Float64)),
          __hq_total: r["__hq_cnt"]!.cast(t.Float64).sum().over(byCols.length ? { by: byCols } : undefined),
          __hq_prev_le: r[leCol]!.cast(t.Float64).shift(1, win).fillNull(minBound),
        }));
        const out = byBucket
          .groupBy(byCols)
          .agg((r) => {
            const le = r[leCol]!.cast(t.Float64);
            const prevLe = r["__hq_prev_le"]!.cast(t.Float64);
            const cnt = r["__hq_cnt"]!.cast(t.Float64);
            const cum = r["__hq_cum"]!.cast(t.Float64);
            const prevCum = r["__hq_prev_cum"]!.cast(t.Float64);
            const total = r["__hq_total"]!.cast(t.Float64);
            const rec: Record<string, C.AggValue> = {
              count: cnt.sum(),
            };
            for (const qc of quantiles) {
              const target = total.mul(qc.q);
              const val = interpExpr(prevLe, le, prevCum, cnt, target, mode);
              rec[qc.label] = when(
                [[total.gt(0).and(cum.ge(target)).and(prevCum.lt(target).or(target.eq(0))), val]],
                nullF64,
              ).min();
            }
            return rec;
          });
        const measures: (readonly [string, Measure])[] = [
          Object.freeze(["count", additiveRole()] as const),
          ...quantiles.map((qc) =>
            Object.freeze([qc.label, nonAdditiveRole(`Histogram quantile ${qc.label} cannot be summed or averaged across groups.`)] as const),
          ),
        ];
        const sorted = byCols.length ? (out as unknown as { sortBy(...s: unknown[]): Frame<DynamicSchema> }).sortBy(...byCols.map((c) => asc(c))) : out;
        return withOptionalRoles(sorted, { measures: Object.freeze(measures) }) as unknown as Frame<HistogramQuantilesSchema<S, Quantiles, By>>;
      }

      requireCol(frame, countsCol, { caller: "otel.histogramQuantiles", label: "countsCol" });
      if (staticBounds === undefined) {
        requireCol(frame, boundsCol, { caller: "otel.histogramQuantiles", label: "boundsCol" });
      }
      const numBounds = staticBounds !== undefined ? staticBounds.length : maxBuckets;
      const numCounts = staticBounds !== undefined ? staticBounds.length + 1 : maxBuckets + 1;
      const base = (frame as Frame<S>).untyped();

      const aggFn = (r: C.RowOf<DynamicSchema>) => {
        const counts = r[countsCol] as unknown as { arr: { at(i: number): Expr<TFloat, boolean> } };
        const rec: Record<string, C.AggValue> = {};
        for (let i = 0; i < numCounts; i++) {
          rec[`__hc_${i}`] = counts.arr.at(i + 1).cast(t.Float64).fillNull(0).sum();
        }
        if (staticBounds === undefined) {
          const bounds = r[boundsCol] as unknown as {
            arr: { at(i: number): Expr<TFloat, boolean>; len(): Expr<TInt, boolean>; max(): Expr<TFloat, boolean> };
          };
          rec["__hb_len"] = bounds.arr.len().cast(t.Float64).max();
          rec["__hb_len_min"] = bounds.arr.len().cast(t.Float64).min();
          rec["__hb_max"] = bounds.arr.max().cast(t.Float64).max();
          for (let i = 0; i < numBounds; i++) {
            const bi = bounds.arr.at(i + 1).cast(t.Float64);
            rec[`__hb_${i}`] = bi.max();
            rec[`__hb_min_${i}`] = bi.min();
          }
        }
        return rec;
      };

      const grouped = byCols.length ? base.groupBy(byCols).agg(aggFn) : base.agg(aggFn);
      const dropNames: string[] = [];
      for (let i = 0; i < numCounts; i++) dropNames.push(`__hc_${i}`);
      if (staticBounds === undefined) {
        dropNames.push("__hb_len", "__hb_len_min", "__hb_max");
        for (let i = 0; i < numBounds; i++) dropNames.push(`__hb_${i}`, `__hb_min_${i}`);
      }

      const withQuantiles = grouped.assign((r) => {
        const cnts: Expr<TFloat, boolean>[] = [];
        const cums: Expr<TFloat, boolean>[] = [];
        let running: Expr<TFloat, boolean> = zeroF64;
        for (let i = 0; i < numCounts; i++) {
          const c = r[`__hc_${i}`]!.cast(t.Float64).fillNull(0);
          cnts.push(c);
          running = running.add(c);
          cums.push(running);
        }
        const total = running;
        const bnds: Expr<TFloat, boolean>[] = [];
        for (let i = 0; i < numBounds; i++) {
          bnds.push(
            staticBounds !== undefined
              ? lit(staticBounds[i]!, t.Float64)
              : r[`__hb_${i}`]!.cast(t.Float64).fillNull(0),
          );
        }
        const bLen = staticBounds === undefined ? r["__hb_len"]!.cast(t.Float64).fillNull(0) : undefined;
        let boundsInvalid: Expr<TBool, boolean> = lit(false, t.Bool);
        if (staticBounds === undefined) {
          const bLenMin = r["__hb_len_min"]!.cast(t.Float64).fillNull(0);
          boundsInvalid = bLen!.ne(bLenMin).or(bLen!.gt(maxBuckets));
          for (let i = 0; i < numBounds; i++) {
            const hi = r[`__hb_${i}`]!.cast(t.Float64);
            const lo = r[`__hb_min_${i}`]!.cast(t.Float64);
            boundsInvalid = boundsInvalid.or(bLen!.ge(i + 1).and(hi.ne(lo).fillNull(false)));
          }
          boundsInvalid = boundsInvalid.fillNull(true);
        }
        const rec: Record<string, C.RowValue> = { count: total };
        for (const qc of quantiles) {
          const target = total.mul(qc.q);
          const branches: [Expr<TBool, boolean>, Expr<TFloat, boolean>][] = [];
          for (let i = 0; i < numBounds; i++) {
            const lower = i === 0 ? lit(minBound, t.Float64) : bnds[i - 1]!;
            const upper = bnds[i]!;
            const prevCum = i === 0 ? zeroF64 : cums[i - 1]!;
            const cond = bLen !== undefined
              ? cums[i]!.ge(target).and(bLen.ge(i + 1))
              : cums[i]!.ge(target);
            branches.push([cond, interpExpr(lower, upper, prevCum, cnts[i]!, target, mode)]);
          }
          const lastBound = staticBounds !== undefined ? bnds[numBounds - 1]! : r["__hb_max"]!.cast(t.Float64);
          rec[qc.label] = when([[total.le(0).or(boundsInvalid), nullF64]], when(branches, lastBound));
        }
        return rec;
      }).drop(...dropNames);

      const measures: (readonly [string, Measure])[] = [
        Object.freeze(["count", additiveRole()] as const),
        ...quantiles.map((qc) =>
          Object.freeze([qc.label, nonAdditiveRole(`Histogram quantile ${qc.label} cannot be summed or averaged across groups.`)] as const),
        ),
      ];
      const sorted = byCols.length ? (withQuantiles as unknown as { sortBy(...s: unknown[]): Frame<DynamicSchema> }).sortBy(...byCols.map((c) => asc(c))) : withQuantiles;
      return withOptionalRoles(sorted, { measures: Object.freeze(measures) }) as unknown as Frame<HistogramQuantilesSchema<S, Quantiles, By>>;
    }) as unknown as FrameFn<S, HistogramQuantilesSchema<S, Quantiles, By>>;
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
  burnRateAlert,
  traceSummary,
  serviceDependencies,
  logSummary,
  correlateLogs,
  counterRate,
  histogramQuantiles,
});
