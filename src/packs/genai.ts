// OpenTelemetry GenAI / LLM telemetry analytics pack (`@chdf/chdf/packs/genai`, §3.2, §5.6; #424, decision 0140).
//
// Pure functions expanding eagerly to core chdf Expr, Agg, Roles, and Frame nodes over
// ClickHouse OpenTelemetry `otel_traces` (`SpanAttributes` `Map(String, String)`) or flat typed LLM span tables:
// - Role preset (`genaiRoles`)
// - OTel `gen_ai.*` Map attribute extraction with flat-table pass-through (`withGenAiAttrs`)
// - Token usage & cache hit analytics (`tokenUsage`)
// - Causal versioned pricing attribution via backward `asofJoin` (`costAttribution`, `checkCausal().ok === true`)
// - Latency percentiles, TTFT & decode throughput (`latencyMetrics`)
// - LLM judge / eval quality summaries (`evalSummary`, all score/rate metrics guarded `nonAdditive`)
// - Multi-step agent/tool trace rollups (`agentTraceTree`)
//
// Zero runtime dependencies, zero prototype patching, zero custom IR nodes, and zero `fn.*` escape hatches:
// every plan produced by `@chdf/chdf/packs/genai` round-trips through `loadPlan(..., { mode: "safe" })`.

import type * as C from "../../spec/contracts.ts";
import type {
  AnyFrame,
  AsSchema,
  ColType,
  CountCol,
  Dimension,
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
  ValidType,
} from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { fail } from "../errors.ts";
import { ascSpec, count as countImpl, descSpec, literal, when as whenImpl } from "../expr.ts";
import { given, takes } from "../takes.ts";
import { t as tImpl, type RType } from "../types.ts";
import { fixedDuration } from "../value.ts";
import { dualFrame, requireCol, requireFrame, requirePrefix } from "./_cols.ts";
import {
  DAY_NS,
  additiveRole,
  dedupeCols as dedupe,
  errorStatusPred as errorPred,
  floorExpr,
  frameColsOf,
  isFrameLike,
  isPlainRecord,
  nonAdditiveRole,
  nonInferredEntityKeys,
  optionalCol,
  ratioRole,
  requireBool,
  requireErrorCode,
  requireTemporalCol,
  requireTz,
  resolveOrderSpec,
  resolveQuantileSpecs,
  resolveTimeAlias,
  resolveTimeCol,
  retractNonAdditiveMeasure,
  scaledMsExpr,
  sortBySpecs,
  strArrayOf,
  strListOf,
  unitScale,
  withOptionalRoles,
} from "./_shared.ts";
import type {
  EntityKeysOfFrame,
  FrameLike,
  KeysOf,
  MatchingFrame,
  OptionalBucketCol,
  PackAggSchema,
  PackAssign,
  PackDurationUnit,
  QuantileCols,
  SameFrame,
  SchemaOfFrame,
  SingleLiteralKey,
} from "./_types.ts";

const t = tImpl as unknown as TypeSpecs;
const count = countImpl as unknown as typeof C.count;
const lit = literal as unknown as typeof C.lit;
const when = whenImpl as unknown as typeof C.when;
const asc = ascSpec as unknown as typeof C.asc;
const desc = descSpec as unknown as typeof C.desc;

// ---------------------------------------------------------------------------
// Public Types & Options Interfaces
// ---------------------------------------------------------------------------

/** Duration unit for span duration or TTFT conversion. */
export type GenAiDurationUnit = PackDurationUnit;

/** Custom attribute extraction spec for `withGenAiAttrs({ custom })`. */
export interface GenAiAttrSpec {
  /** Key inside the `SpanAttributes` map (e.g. `"gen_ai.prompt.version"`). */
  readonly key: string;
  /** Target scalar type (`"string"` default, `"float"` for `Float64`, `"int"` for `Int64`). */
  readonly type?: "string" | "float" | "int";
}

export interface GenAiRolesOptions {
  /** Event timestamp column name (alias `on`; default `"Timestamp"`). Sets `eventTime`. */
  readonly time?: string;
  /** Alias for `time`: event timestamp column name (default `"Timestamp"`). Sets `eventTime`. */
  readonly on?: string;
  /** Trace identifier column name (default `"TraceId"`). Used in `entityKeys` when `entity` is omitted. */
  readonly traceId?: string;
  /** Span identifier column name (default `"SpanId"`). Used in `entityKeys` when `entity` is omitted. */
  readonly spanId?: string;
  /** Explicit entity key column(s) overriding `[traceId, spanId]`. Sets `entityKeys`. */
  readonly entity?: string | readonly string[];
  /** Declare `(entityKeys)` unique across rows (defaults to `true` when `entity` is omitted, else `false`). */
  readonly uniqueKeys?: boolean;
  /** Optional LLM model column tagged as a `dimension`. */
  readonly model?: string;
  /** Optional LLM system/provider column tagged as a `dimension`. */
  readonly system?: string;
  /** Optional GenAI operation column tagged as a `dimension`. */
  readonly operation?: string;
  /** Optional prompt version column tagged as a `dimension`. */
  readonly promptVersion?: string;
  /** Additional dimension column(s) tagged as `dimensions`. */
  readonly dimensions?: string | readonly string[];
  /** Optional input token count column tagged as an additive measure (`unit: "tokens"`). */
  readonly inputTokens?: string;
  /** Optional output token count column tagged as an additive measure (`unit: "tokens"`). */
  readonly outputTokens?: string;
  /** Optional cached token count column tagged as an additive measure (`unit: "tokens"`). */
  readonly cachedTokens?: string;
  /** Optional span cost column tagged as an additive measure (with optional `currency`/`currencyColumn`). */
  readonly cost?: string;
  /** Additional additive measure column(s). */
  readonly measures?: string | readonly string[];
  /** Fixed ISO currency code applied to `cost` (and `measures`) for L12 checks. */
  readonly currency?: string;
  /** Currency column name applied to `cost` (and `measures`) for L12 checks. */
  readonly currencyColumn?: string;
  /** Optional time-to-first-token column tagged as `nonAdditive` (`unit: "ms"`). */
  readonly ttft?: string;
  /** Optional tokens-per-second column tagged as `nonAdditive` (`unit: "tokens/s"`). */
  readonly tps?: string;
  /** Optional evaluation score column tagged as `nonAdditive`. */
  readonly evalScore?: string;
  /** Additional non-additive numeric column(s). */
  readonly nonAdditive?: string | readonly string[];
}

export interface WithGenAiAttrsOptions<
  Prefix extends string = "",
  Overwrite extends boolean = false,
  Custom extends Readonly<Record<string, string | GenAiAttrSpec>> | undefined = undefined,
> {
  /** OTel span attributes `Map(String, String)` column name (default `"SpanAttributes"`). */
  readonly attrs?: string;
  /** Optional prefix prepended to extracted column names (default `""`). */
  readonly prefix?: Prefix;
  /** Unit of `gen_ai.server.time_to_first_token` values in `attrs` (default `"ms"`, scaled to `ttft_ms`). */
  readonly ttftUnit?: GenAiDurationUnit;
  /** Overwrite existing flat columns when present on the input frame (default `false`). */
  readonly overwrite?: Overwrite;
  /** Additional attribute keys to extract into typed scalar columns (`{ outCol: "attr.key" | { key, type? } }`). */
  readonly custom?: Custom;
}

export interface TokenUsageOptions<
  Model extends string = "model",
  BucketAs extends string = "bucket",
  Every extends FixedDurationInput | undefined = undefined,
  By extends string | readonly string[] | undefined = undefined,
> {
  /** Model column name (default `"model"`). */
  readonly model?: Model;
  /** Input token count column name (default `"input_tokens"`). */
  readonly inputTokens?: string;
  /** Output token count column name (default `"output_tokens"`). */
  readonly outputTokens?: string;
  /** Cached input token count column name (defaults to `"cached_tokens"` when present on schema, else `0`). */
  readonly cachedTokens?: string;
  /** Optional span status column name (defaults to `"StatusCode"` when present on schema). */
  readonly status?: string;
  /** Error status code value(s) matched against `status` (default `["STATUS_CODE_ERROR", "Error"]`). */
  readonly errorCode?: string | readonly string[];
  /** Timestamp column name used when `every` time bucketing is set (alias `on`; default annotated `eventTime` or `"Timestamp"`). */
  readonly time?: string;
  /** Alias for `time`: timestamp column name used when `every` time bucketing is set (default annotated `eventTime` or `"Timestamp"`). */
  readonly on?: string;
  /** Optional fixed time bucket width (e.g. `"5m"`, `"1h"`, `"1d"`). */
  readonly every?: Every;
  /** Optional IANA time zone for time bucketing. */
  readonly tz?: string;
  /** Output time bucket column name (default `"bucket"`). */
  readonly bucketAs?: BucketAs;
  /** Optional additional grouping column(s) alongside `model`. */
  readonly by?: By;
}

export type GenAiCacheSemantics = "subset" | "disjoint";

export interface CostAttributionOptions<
  Model extends string = "model",
  Summarize extends boolean = false,
  By extends string | readonly string[] | undefined = undefined,
  CacheWriteTok extends string | undefined = undefined,
  CurrencyCol extends string | undefined = undefined,
> {
  /** Model column name on `spans` (default `"model"`). */
  readonly model?: Model;
  /** Model column name on `pricing` (defaults to `model`, i.e. `"model"`). */
  readonly pricingModel?: string;
  /** Event timestamp column name on `spans` (alias `on`; default annotated `eventTime` or `"Timestamp"`). */
  readonly time?: string;
  /** Alias for `time`: event timestamp column name on `spans` (default annotated `eventTime` or `"Timestamp"`). */
  readonly on?: string;
  /** Version effective timestamp column name on `pricing` (default annotated `eventTime` or `"effective_at"`). */
  readonly effectiveAt?: string;
  /** Input token count column name on `spans` (default `"input_tokens"`). */
  readonly inputTokens?: string;
  /** Output token count column name on `spans` (default `"output_tokens"`). */
  readonly outputTokens?: string;
  /** Cached input read token count column name on `spans` (defaults to `"cached_tokens"` when present, else `0`). */
  readonly cachedTokens?: string;
  /** Cached input write/creation token count column name on `spans` (defaults to `"cache_write_tokens"` when present, else `0`). */
  readonly cacheWriteTokens?: CacheWriteTok;
  /**
   * Relationship between `inputTokens` and cached token counts:
   * - `"subset"` (default, OpenAI/OTel): `inputTokens` already includes cached tokens, so uncached input = `max(0, input - cachedRead - cacheWrite)`.
   * - `"disjoint"` (Anthropic): `inputTokens` excludes cache reads and cache writes, so uncached input = `inputTokens`.
   */
  readonly cacheSemantics?: GenAiCacheSemantics;
  /** Input price per 1M tokens column name on `pricing` (default `"input_per_1m"`). */
  readonly inputPer1m?: string;
  /** Output price per 1M tokens column name on `pricing` (default `"output_per_1m"`). */
  readonly outputPer1m?: string;
  /** Cached read price per 1M tokens column name on `pricing` (defaults to `"cache_read_per_1m"` when present, else `inputPer1m`). */
  readonly cacheReadPer1m?: string;
  /** Cached write price per 1M tokens: literal numeric rate OR `pricing` column name (defaults to `"cache_write_per_1m"` on `pricing` when present, else `inputPer1m`). */
  readonly cacheWritePer1m?: number | string;
  /** Join mode for backward `asofJoin`: `"left"` (default, keeps unmatched spans as NULL) or `"inner"`. */
  readonly how?: "left" | "inner";
  /** Optional fixed currency code attached to emitted cost measures via `withRoles()` (e.g. `"USD"`). */
  readonly currency?: string;
  /** Optional currency column name attached to emitted cost measures via `withRoles()`. */
  readonly currencyColumn?: CurrencyCol;
  /** When `true`, aggregates span costs by `by` (default `[model]`) into `calls`, tokens, costs, and `cost_per_call`. */
  readonly summarize?: Summarize;
  /** Grouping column(s) when `summarize: true` (default `[model]`; pass `[]` for whole-table summary). */
  readonly by?: By;
  /** Tie-break strategy on `pricing` for equal `(pricingModel, effectiveAt)` timestamps. */
  readonly tieBreak?: "unique" | string | readonly string[];
}

export interface LatencyMetricsOptions<
  By extends string | readonly string[] | undefined = undefined,
  BucketAs extends string = "bucket",
  Every extends FixedDurationInput | undefined = undefined,
  Quantiles extends readonly number[] | undefined = undefined,
  Ttft extends string | undefined = undefined,
  Model extends string = "model",
> {
  /** Model column name used as the grouping key when `by` is omitted (default `"model"`). Mutually exclusive with `by`. */
  readonly model?: Model;
  /** Span duration column name (default `"Duration"`). */
  readonly duration?: string;
  /** Unit of `duration` column (default `"ns"`). */
  readonly durationUnit?: GenAiDurationUnit;
  /** Output token count column name used for `tokens_per_sec` (default `"output_tokens"`). */
  readonly outputTokens?: string;
  /** Time-to-first-token column name (defaults to `"ttft_ms"` when present on schema; omit if unavailable). */
  readonly ttft?: Ttft;
  /** Unit of `ttft` column (default `"ms"`). */
  readonly ttftUnit?: GenAiDurationUnit;
  /** Grouping column(s) (default `["model"]`; pass `[]` for whole-table summary). Mutually exclusive with `model`. */
  readonly by?: By;
  /** Timestamp column name used when `every` time bucketing is set (alias `on`; default annotated `eventTime` or `"Timestamp"`). */
  readonly time?: string;
  /** Alias for `time`: timestamp column name used when `every` time bucketing is set (default annotated `eventTime` or `"Timestamp"`). */
  readonly on?: string;
  /** Optional fixed time bucket width (e.g. `"5m"`, `"1h"`). */
  readonly every?: Every;
  /** Optional IANA time zone for time bucketing. */
  readonly tz?: string;
  /** Output time bucket column name (default `"bucket"`). */
  readonly bucketAs?: BucketAs;
  /** Latency quantiles in `[0, 1]` to compute (defaults to `[0.5, 0.95, 0.99]` for duration and `[0.5, 0.95]` for TTFT). */
  readonly quantiles?: Quantiles;
  /** When `true`, uses ClickHouse approximate quantiles (`quantile(..., { approx: true })`). */
  readonly approx?: boolean;
}

export interface EvalSummaryOptions<
  By extends string | readonly string[] | undefined = undefined,
  Model extends string = "model",
> {
  /** Model column name used as the grouping key when `by` is omitted (default `"model"`). Mutually exclusive with `by`. */
  readonly model?: Model;
  /** Numeric evaluation/judge score column name (default `"score"`). */
  readonly score?: string;
  /** Minimum score threshold for a passing evaluation (`score >= passThreshold`, default `0.5`). */
  readonly passThreshold?: number;
  /** Grouping column(s) (default `["model"]`; pass `[]` for overall summary). Mutually exclusive with `model`. */
  readonly by?: By;
}

export interface AgentTraceTreeOptions<TraceId extends string | undefined = undefined> {
  /** Trace identifier column name (default annotated `(TraceId, SpanId)` entity keys or `"TraceId"`). */
  readonly traceId?: TraceId;
  /** Span identifier column name (default annotated `(TraceId, SpanId)` entity keys or `"SpanId"`). */
  readonly spanId?: string;
  /** Parent span identifier column name (default `"ParentSpanId"`). */
  readonly parentSpanId?: string;
  /** Span timestamp column name (alias `on`; default annotated `eventTime` or `"Timestamp"`). */
  readonly time?: string;
  /** Alias for `time`: span timestamp column name (default annotated `eventTime` or `"Timestamp"`). */
  readonly on?: string;
  /** Span duration column name (default `"Duration"`). */
  readonly duration?: string;
  /** Unit of `duration` column (default `"ns"`). */
  readonly durationUnit?: GenAiDurationUnit;
  /** GenAI operation column name (default `"operation"`, e.g. `"chat"`, `"execute_tool"`, `"invoke_agent"`). */
  readonly operation?: string;
  /** Input token count column name (defaults to `"input_tokens"` when present on schema, else `0`). */
  readonly inputTokens?: string;
  /** Output token count column name (defaults to `"output_tokens"` when present on schema, else `0`). */
  readonly outputTokens?: string;
  /** Span status column name (defaults to `"StatusCode"` when present on schema). */
  readonly status?: string;
  /** Error status code value(s) matched against `status` (default `["STATUS_CODE_ERROR", "Error"]`). */
  readonly errorCode?: string | readonly string[];
  /** Optional pre-computed integer span depth column; when omitted, exact parent-chain depth (0..4+) is computed from `ParentSpanId`. */
  readonly depth?: string;
  /** Case-insensitive `operation` values counted as LLM calls (default `["chat", "text_completion", "completion", "generate_content", "embeddings"]`). */
  readonly llmOperations?: readonly string[];
  /** Case-insensitive `operation` values counted as tool calls (default `["execute_tool", "tool", "tool_call", "function_call"]`). */
  readonly toolOperations?: readonly string[];
}

type GenAiBaseAttrs<Prefix extends string> = {
  readonly [K in `${Prefix}model` | `${Prefix}system` | `${Prefix}operation` | `${Prefix}finish_reasons`]: ColType<TStr, true>;
} & {
  readonly [K in `${Prefix}input_tokens` | `${Prefix}output_tokens` | `${Prefix}cached_tokens`]: ColType<TInt<64, true>, true>;
} & {
  readonly [K in `${Prefix}ttft_ms`]: ColType<TFloat, true>;
};

type CustomAttrCol<V> =
  V extends { readonly type: "float" }
    ? ColType<TFloat, true>
    : V extends { readonly type: "int" }
      ? ColType<TInt<64, true>, true>
      : ColType<TStr, true>;

type SchemaVal<T> = T extends ColType<ValidType, boolean>
  ? T
  : ColType<ValidType, boolean>;

type GenAiCustomAttrs<
  Prefix extends string,
  Custom extends Readonly<Record<string, string | GenAiAttrSpec>>,
> = {
  readonly [K in keyof Custom & string as `${Prefix}${K}`]: CustomAttrCol<Custom[K]>;
};

type GenAiMerge<Base extends Schema, Cust extends Schema> = {
  readonly [K in keyof Base | keyof Cust]: K extends keyof Cust
    ? SchemaVal<Cust[K]>
    : K extends keyof Base
      ? SchemaVal<Base[K]>
      : never;
};

type GenAiPreserveExisting<S extends Schema, Added extends Schema> =
  string extends keyof S
    ? DynamicSchema
    : string extends keyof Added
      ? DynamicSchema
      : AsSchema<
          Simplify<{
            readonly [K in keyof S | keyof Added]: K extends keyof S
              ? SchemaVal<S[K]>
              : SchemaVal<Added[Extract<K, keyof Added>]>;
          }>
        >;

export type WithGenAiAttrsSchema<
  S extends Schema,
  Prefix extends string = "",
  Overwrite extends boolean = false,
  Custom extends Readonly<Record<string, string | GenAiAttrSpec>> | undefined = undefined,
> = string extends Prefix
  ? DynamicSchema
  : [Custom] extends [undefined]
    ? [Overwrite] extends [true]
      ? PackAssign<S, GenAiBaseAttrs<Prefix>>
      : GenAiPreserveExisting<S, GenAiBaseAttrs<Prefix>>
    : [Custom] extends [Readonly<Record<string, string | GenAiAttrSpec>>]
      ? string extends keyof Custom
        ? DynamicSchema
        : [Overwrite] extends [true]
          ? PackAssign<S, GenAiMerge<GenAiBaseAttrs<Prefix>, GenAiCustomAttrs<Prefix, Custom>>>
          : GenAiPreserveExisting<S, GenAiMerge<GenAiBaseAttrs<Prefix>, GenAiCustomAttrs<Prefix, Custom>>>
      : DynamicSchema;

export type TokenUsageSchema<
  S extends Schema,
  Model extends string = "model",
  BucketAs extends string = "bucket",
  Every extends FixedDurationInput | undefined = undefined,
  By extends string | readonly string[] | undefined = undefined,
> = PackAggSchema<
  S,
  Model | KeysOf<By>,
  OptionalBucketCol<Every, BucketAs> & {
    readonly calls: CountCol;
    readonly input_tokens: ColType<TFloat, false>;
    readonly output_tokens: ColType<TFloat, false>;
    readonly cached_tokens: ColType<TFloat, false>;
    readonly total_tokens: ColType<TFloat, false>;
    readonly cache_hit_rate: ColType<TFloat, false>;
    readonly avg_input_tokens: ColType<TFloat, false>;
    readonly avg_output_tokens: ColType<TFloat, false>;
    readonly error_rate: ColType<TFloat, false>;
  },
  ColType<TStr, false>
>;

type CostAttrSummaryKeys<
  Model extends string,
  By extends string | readonly string[] | undefined,
  CurrencyCol extends string | undefined,
> = ([By] extends [undefined] ? Model : KeysOf<By>) | ([CurrencyCol] extends [string] ? CurrencyCol : never);

type CostAttrHasCacheWrite<L extends Schema, CacheWriteTok extends string | undefined> =
  [CacheWriteTok] extends [string]
    ? true
    : "cache_write_tokens" extends keyof L
      ? true
      : false;

export type CostAttributionSchema<
  L extends Schema,
  Model extends string = "model",
  Summarize extends boolean = false,
  By extends string | readonly string[] | undefined = undefined,
  CacheWriteTok extends string | undefined = undefined,
  CurrencyCol extends string | undefined = undefined,
> = [Summarize] extends [true]
  ? PackAggSchema<
      L,
      CostAttrSummaryKeys<Model, By, CurrencyCol>,
      {
        readonly calls: CountCol;
        readonly input_tokens: ColType<TFloat, false>;
        readonly output_tokens: ColType<TFloat, false>;
        readonly cached_tokens: ColType<TFloat, false>;
      } & (CostAttrHasCacheWrite<L, CacheWriteTok> extends true
        ? { readonly cache_write_tokens: ColType<TFloat, false> }
        : {}) & {
          readonly input_cost: ColType<TFloat, true>;
          readonly output_cost: ColType<TFloat, true>;
          readonly cache_cost: ColType<TFloat, true>;
          readonly total_cost: ColType<TFloat, true>;
          readonly cache_savings: ColType<TFloat, true>;
          readonly cost_per_call: ColType<TFloat, true>;
        },
      ColType<TStr, false>
    >
  : [Summarize] extends [false]
    ? PackAssign<
        L,
        {
          readonly input_cost: ColType<TFloat, true>;
          readonly output_cost: ColType<TFloat, true>;
          readonly cache_cost: ColType<TFloat, true>;
          readonly total_cost: ColType<TFloat, true>;
          readonly cache_savings: ColType<TFloat, true>;
        }
      >
    : DynamicSchema;

type LatencyHasTtft<S extends Schema, Ttft extends string | undefined> =
  [Ttft] extends [string] ? true : "ttft_ms" extends keyof S ? true : false;

export type LatencyMetricsSchema<
  S extends Schema,
  By extends string | readonly string[] | undefined = undefined,
  BucketAs extends string = "bucket",
  Every extends FixedDurationInput | undefined = undefined,
  Quantiles extends readonly number[] | undefined = undefined,
  Ttft extends string | undefined = undefined,
  Model extends string = "model",
> = PackAggSchema<
  S,
  [By] extends [undefined] ? Model : KeysOf<By>,
  OptionalBucketCol<Every, BucketAs> & {
    readonly calls: CountCol;
  } & QuantileCols<
      Quantiles extends readonly number[] ? Quantiles : readonly [0.5, 0.95, 0.99],
      "duration_p",
      "_ms"
    > &
    (LatencyHasTtft<S, Ttft> extends true
      ? QuantileCols<Quantiles extends readonly number[] ? Quantiles : readonly [0.5, 0.95], "ttft_p", "_ms">
      : {}) & {
      readonly tokens_per_sec: ColType<TFloat, false>;
    },
  ColType<TStr, false>
>;

export type EvalSummarySchema<
  S extends Schema,
  By extends string | readonly string[] | undefined = undefined,
  Model extends string = "model",
> = PackAggSchema<
  S,
  [By] extends [undefined] ? Model : KeysOf<By>,
  {
    readonly eval_count: CountCol;
    readonly mean_score: ColType<TFloat, true>;
    readonly p10_score: ColType<TFloat, true>;
    readonly p50_score: ColType<TFloat, true>;
    readonly p90_score: ColType<TFloat, true>;
    readonly std_score: ColType<TFloat, true>;
    readonly pass_rate: ColType<TFloat, false>;
  },
  ColType<TStr, false>
>;

type GenAiTraceKey<
  S extends Schema,
  TraceId extends string | undefined,
  EK extends string = never,
> = [TraceId] extends [undefined]
  ? [keyof S & EK] extends [never]
    ? "TraceId" extends keyof S
      ? "TraceId"
      : string
    : [SingleLiteralKey<keyof S & EK>] extends [never]
      ? "TraceId" extends keyof S & EK
        ? "TraceId"
        : string
      : "TraceId" extends keyof S
        ? "TraceId"
        : string
  : [TraceId] extends [string]
    ? TraceId
    : string;

export type AgentTraceTreeSchema<
  S extends Schema,
  TraceId extends string | undefined = undefined,
  EK extends string = never,
> = PackAggSchema<
  S,
  GenAiTraceKey<S, TraceId, EK>,
  {
    readonly span_count: CountCol;
    readonly llm_calls: CountCol;
    readonly tool_calls: CountCol;
    readonly max_depth: ColType<TInt<64, true>, true>;
    readonly total_tokens: ColType<TFloat, false>;
    readonly total_duration_ms: ColType<TFloat, false>;
    readonly has_error: ColType<TBool, false>;
    readonly first_ts: ColType<TTime, true>;
    readonly last_ts: ColType<TTime, true>;
    readonly root_operation: ColType<TStr, true>;
  },
  ColType<TStr, false>
>;

export interface CostAttributionFn {
  <
    L extends FrameLike,
    const Model extends string = "model",
    const Summarize extends boolean = false,
    const By extends string | readonly string[] | undefined = undefined,
    const CacheWriteTok extends string | undefined = undefined,
    const CurrencyCol extends string | undefined = undefined,
  >(
    spans: L,
    pricing: MatchingFrame<L>,
    opts?: CostAttributionOptions<Model, Summarize, By, CacheWriteTok, CurrencyCol>,
  ): SameFrame<L, CostAttributionSchema<SchemaOfFrame<L>, Model, Summarize, By, CacheWriteTok, CurrencyCol>>;
  <
    R extends FrameLike,
    const Model extends string = "model",
    const Summarize extends boolean = false,
    const By extends string | readonly string[] | undefined = undefined,
    const CacheWriteTok extends string | undefined = undefined,
    const CurrencyCol extends string | undefined = undefined,
  >(
    pricing: R,
    opts?: CostAttributionOptions<Model, Summarize, By, CacheWriteTok, CurrencyCol>,
  ): R extends { readonly sql: unknown }
    ? <S extends Schema = DynamicSchema>(
        spans: Frame<S>,
      ) => Frame<CostAttributionSchema<S, Model, Summarize, By, CacheWriteTok, CurrencyCol>>
    : <S extends Schema = DynamicSchema>(
        spans: LocalFrame<S>,
      ) => LocalFrame<CostAttributionSchema<S, Model, Summarize, By, CacheWriteTok, CurrencyCol>>;
}

export interface RetrievalMetricsOptions<
  Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
  By extends string | readonly string[] | undefined = undefined,
  Every extends FixedDurationInput | undefined = undefined,
> {
  /** Grouping columns (default `[]` for global summary). */
  readonly by?: By;
  /** Optional time bucket duration (e.g. `"5m"`, `"1h"`). */
  readonly every?: Every;
  /** Timestamp column (alias for `time`). */
  readonly on?: string;
  /** Timestamp column (default `eventTime` role or `"Timestamp"`). */
  readonly time?: string;
  /** Optional IANA timezone for bucketing. */
  readonly tz?: string;
  /** Retrieval latency column in milliseconds (default `"retrieval_latency_ms"`). */
  readonly latencyMs?: string;
  /** Number of chunks retrieved column (default `"chunks_retrieved"`). */
  readonly chunks?: string;
  /** Context tokens column (default `"context_tokens"`). */
  readonly contextTokens?: string;
  /** Optional max context window tokens column (auto-detected if `"max_context_tokens"` exists). */
  readonly maxContextTokens?: string;
  /** Optional top-1/k similarity score column (auto-detected if `"top_score"` exists). */
  readonly topScore?: string;
  /** Optional retrieval hit boolean/0-1 column (auto-detected if `"hit"` exists). */
  readonly hit?: string;
  /** Latency quantiles in `(0, 1]` (default `[0.5, 0.95, 0.99]`). */
  readonly quantiles?: Quantiles;
}

export interface ConversationSummaryOptions<
  SessionId extends string = "session_id",
  By extends string | readonly string[] | undefined = undefined,
> {
  /** Conversation/thread/session ID column (default `"session_id"`). */
  readonly sessionId?: SessionId;
  /** Extra grouping columns alongside `sessionId`. */
  readonly by?: By;
  /** Timestamp column (alias for `time`, default `eventTime` role or `"timestamp"`). */
  readonly on?: string;
  /** Timestamp column (default `eventTime` role or `"timestamp"`). */
  readonly time?: string;
  /** Optional input token count column (auto-detected if `"input_tokens"` exists). */
  readonly inputTokens?: string;
  /** Optional output token count column (auto-detected if `"output_tokens"` exists). */
  readonly outputTokens?: string;
  /** Optional total token count column (auto-detected if `"total_tokens"` exists). */
  readonly totalTokens?: string;
  /** Optional cost column (auto-detected if `"cost_usd"` exists). */
  readonly cost?: string;
  /** Optional status/error column (auto-detected if `"status"` exists). */
  readonly status?: string;
  /** Error status values for `ended_with_error` (default `["ERROR", "STATUS_CODE_ERROR", "Error"]`). */
  readonly errorCode?: string | readonly string[];
}

export type RetrievalMetricsSchema<
  S extends Schema = DynamicSchema,
  Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
  By extends string | readonly string[] | undefined = undefined,
  Every extends FixedDurationInput | undefined = undefined,
> = PackAggSchema<
  S,
  KeysOf<By>,
  OptionalBucketCol<Every> & {
    readonly retrieval_count: CountCol;
    readonly total_chunks: ColType<TFloat, true>;
    readonly avg_chunks: ColType<TFloat, true>;
    readonly avg_context_tokens: ColType<TFloat, true>;
  } & QuantileCols<Quantiles, "p", "_latency_ms"> & {
    readonly avg_context_utilization?: ColType<TFloat, true>;
    readonly avg_top_score?: ColType<TFloat, true>;
    readonly p50_top_score?: ColType<TFloat, true>;
    readonly hit_rate?: ColType<TFloat, true>;
  }
>;

export type ConversationSummarySchema<
  S extends Schema = DynamicSchema,
  SessionId extends string = "session_id",
  By extends string | readonly string[] | undefined = undefined,
> = PackAggSchema<
  S,
  SessionId | KeysOf<By>,
  {
    readonly turn_count: CountCol;
    readonly first_ts: ColType<TTime, true>;
    readonly last_ts: ColType<TTime, true>;
    readonly duration_s: ColType<TFloat, true>;
    readonly is_single_turn: ColType<TBool, false>;
    readonly total_tokens?: ColType<TFloat, true>;
    readonly first_turn_tokens?: ColType<TFloat, true>;
    readonly last_turn_tokens?: ColType<TFloat, true>;
    readonly token_growth?: ColType<TFloat, true>;
    readonly token_growth_ratio?: ColType<TFloat, true>;
    readonly total_cost?: ColType<TFloat, true>;
    readonly ended_with_error?: ColType<TBool, false>;
  }
>;

export interface GenAiNamespace {
  readonly genaiRoles: typeof genaiRoles;
  readonly withGenAiAttrs: typeof withGenAiAttrs;
  readonly tokenUsage: typeof tokenUsage;
  readonly costAttribution: typeof costAttribution;
  readonly latencyMetrics: typeof latencyMetrics;
  readonly evalSummary: typeof evalSummary;
  readonly agentTraceTree: typeof agentTraceTree;
  readonly retrievalMetrics: typeof retrievalMetrics;
  readonly conversationSummary: typeof conversationSummary;
}

// ---------------------------------------------------------------------------
// Internal Validation & Pure IR Helpers
// ---------------------------------------------------------------------------

const DEFAULT_LLM_OPS = /* @__PURE__ */ Object.freeze(["chat", "text_completion", "completion", "generate_content", "embeddings"]);
const DEFAULT_TOOL_OPS = /* @__PURE__ */ Object.freeze(["execute_tool", "tool", "tool_call", "function_call"]);

function resolveTraceEntityCols(
  frame: AnyFrame,
  explicitTraceId: string | undefined,
  explicitSpanId: string | undefined,
): { readonly traceIdCol: string; readonly spanIdCol: string } {
  const keys = nonInferredEntityKeys(frame);
  const pair = keys && keys.length >= 2 ? keys : undefined;
  const traceIdCol = explicitTraceId !== undefined ? ident(explicitTraceId) : (pair?.[0] ?? "TraceId");
  const spanIdCol = explicitSpanId !== undefined ? ident(explicitSpanId) : (pair?.[1] ?? "SpanId");
  return { traceIdCol, spanIdCol };
}

// ---------------------------------------------------------------------------
// 1. Semantic Role Preset (`genaiRoles`)
// ---------------------------------------------------------------------------

/**
 * Semantic role overlay for OpenTelemetry GenAI / LLM span tables (`eventTime`, `entityKeys` for trace/span/model,
 * `dimensions` for model/system/operation/prompt_version, additive `measures` for token counts & cost with optional
 * currency, and `nonAdditive` guards for TTFT, TPS, and eval scores).
 */
export const genaiRoles: (opts?: GenAiRolesOptions) => ScopedRoles<never> = /* @__PURE__ */ takes(
  "genai.genaiRoles",
  "1 time on traceId spanId entity uniqueKeys model system operation promptVersion dimensions inputTokens outputTokens cachedTokens cost measures currency currencyColumn ttft tps evalScore nonAdditive",
  (opts: GenAiRolesOptions = {}): ScopedRoles<never> => {
    const timeCol = resolveTimeAlias(opts.on, opts.time, "genai.genaiRoles", "time") ?? "Timestamp";
    const entityCols =
      opts.entity !== undefined
        ? strListOf(opts.entity, "genai.genaiRoles", "entity")
        : [ident(opts.traceId ?? "TraceId"), ident(opts.spanId ?? "SpanId")];
    if (entityCols.length === 0) {
      fail("E-TYPE", "genai.genaiRoles({ entity }) must contain at least one column.");
    }
    const uniqueKeys = requireBool(opts.uniqueKeys, opts.entity === undefined, "genai.genaiRoles", "uniqueKeys");
    if (opts.currency !== undefined && typeof opts.currency !== "string") {
      fail("E-TYPE", "genai.genaiRoles({ currency }) must be a string.");
    }
    const currencyColumn = opts.currencyColumn !== undefined ? ident(opts.currencyColumn) : undefined;

    const dimNames = dedupe([
      ...(opts.model !== undefined ? [ident(opts.model)] : []),
      ...(opts.system !== undefined ? [ident(opts.system)] : []),
      ...(opts.operation !== undefined ? [ident(opts.operation)] : []),
      ...(opts.promptVersion !== undefined ? [ident(opts.promptVersion)] : []),
      ...strListOf(opts.dimensions, "genai.genaiRoles", "dimensions"),
    ]);
    const dimensions: (readonly [string, Dimension])[] = dimNames.map((col) =>
      Object.freeze([col, Object.freeze({ enabled: true as const })] as const),
    );

    const seenMeasures = new Set<string>();
    const measures: (readonly [string, Measure])[] = [];
    const addMeasure = (col: string, spec: Measure): void => {
      if (seenMeasures.has(col)) {
        fail("E-TYPE", `genai.genaiRoles() declared measure column ${JSON.stringify(col)} more than once.`);
      }
      seenMeasures.add(col);
      measures.push(Object.freeze([col, spec] as const));
    };

    for (const tok of [opts.inputTokens, opts.outputTokens, opts.cachedTokens]) {
      if (tok !== undefined) addMeasure(ident(tok), additiveRole({ unit: "tokens" }));
    }
    if (opts.cost !== undefined) {
      addMeasure(
        ident(opts.cost),
        additiveRole({
          ...(opts.currency !== undefined ? { currency: opts.currency } : {}),
          ...(currencyColumn !== undefined ? { currencyColumn } : {}),
        }),
      );
    }
    for (const m of strListOf(opts.measures, "genai.genaiRoles", "measures")) {
      addMeasure(
        m,
        additiveRole({
          ...(opts.currency !== undefined ? { currency: opts.currency } : {}),
          ...(currencyColumn !== undefined ? { currencyColumn } : {}),
        }),
      );
    }
    if (opts.ttft !== undefined) {
      addMeasure(ident(opts.ttft), nonAdditiveRole("Time-to-first-token is a per-call latency and cannot be summed.", "ms"));
    }
    if (opts.tps !== undefined) {
      addMeasure(ident(opts.tps), nonAdditiveRole("Tokens-per-second is a throughput rate and cannot be summed or averaged.", "tokens/s"));
    }
    if (opts.evalScore !== undefined) {
      addMeasure(ident(opts.evalScore), nonAdditiveRole("Evaluation scores are non-additive across rows."));
    }
    for (const col of strListOf(opts.nonAdditive, "genai.genaiRoles", "nonAdditive")) {
      addMeasure(col, nonAdditiveRole("Non-additive GenAI metric cannot be summed or averaged across rows."));
    }

    return Object.freeze({
      eventTime: timeCol,
      entityKeys: Object.freeze(dedupe(entityCols)),
      ...(uniqueKeys ? { uniqueKeys: true as const } : {}),
      ...(dimensions.length > 0 ? { dimensions: Object.freeze(dimensions) } : {}),
      ...(measures.length > 0 ? { measures: Object.freeze(measures) } : {}),
    }) as unknown as ScopedRoles<never>;
  },
);

// ---------------------------------------------------------------------------
// 2. OTel `gen_ai.*` Attribute Extraction (`withGenAiAttrs`)
// ---------------------------------------------------------------------------

interface ResolvedAttr {
  readonly outCol: string;
  readonly key: string;
  readonly type: "string" | "float" | "int";
  readonly scale: number;
}

const VALID_ATTR_TYPES = /* @__PURE__ */ new Set(["string", "float", "int"]);

function parseCustomAttrs(raw: unknown, prefix: string): readonly ResolvedAttr[] {
  if (raw === undefined) return [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("E-TYPE", "genai.withGenAiAttrs({ custom }) must be a plain object mapping output names to attribute keys or specs.");
  }
  const out: ResolvedAttr[] = [];
  for (const [col, spec] of Object.entries(raw as Record<string, unknown>)) {
    const outCol = ident(`${prefix}${col}`);
    if (typeof spec === "string") {
      if (!spec.length) fail("E-TYPE", `genai.withGenAiAttrs({ custom.${col} }) attribute key must be non-empty.`);
      out.push({ outCol, key: spec, type: "string", scale: 1 });
    } else if (spec && typeof spec === "object" && !Array.isArray(spec)) {
      const obj = spec as Record<string, unknown>;
      for (const k of Object.keys(obj)) {
        if (k !== "key" && k !== "type") {
          fail("E-TYPE", `genai.withGenAiAttrs({ custom.${col} }) has unknown key ${JSON.stringify(k)} (expected "key" and optional "type").`);
        }
      }
      if (typeof obj["key"] !== "string" || !obj["key"].length) {
        fail("E-TYPE", `genai.withGenAiAttrs({ custom.${col}.key }) must be a non-empty string.`);
      }
      const attrType = (obj["type"] ?? "string") as "string" | "float" | "int";
      if (typeof attrType !== "string" || !VALID_ATTR_TYPES.has(attrType)) {
        fail("E-TYPE", `genai.withGenAiAttrs({ custom.${col}.type }) must be "string", "float", or "int", got ${JSON.stringify(attrType)}.`);
      }
      out.push({ outCol, key: obj["key"], type: attrType, scale: 1 });
    } else {
      fail("E-TYPE", `genai.withGenAiAttrs({ custom.${col} }) must be a string attribute key or { key, type? }.`);
    }
  }
  return out;
}

/**
 * Extract OpenTelemetry GenAI semantic-convention attributes (`gen_ai.request.model`, `gen_ai.system`,
 * `gen_ai.operation.name`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`,
 * `gen_ai.usage.cache_read_input_tokens`, `gen_ai.response.finish_reasons`, `gen_ai.server.time_to_first_token`,
 * plus optional `custom` keys) from a `Map(String, String)` `SpanAttributes` column into typed scalar columns
 * with safe `NULL` handling when keys are absent or empty — or pass through untouched if columns are already flattened.
 */
export const withGenAiAttrs: {
  <
    F extends FrameLike,
    const Prefix extends string = "",
    const Overwrite extends boolean = false,
    const Custom extends Readonly<Record<string, string | GenAiAttrSpec>> | undefined = undefined,
  >(
    frame: F,
    opts?: WithGenAiAttrsOptions<Prefix, Overwrite, Custom>,
  ): SameFrame<F, WithGenAiAttrsSchema<SchemaOfFrame<F>, Prefix, Overwrite, Custom>>;
  <
    S extends Schema = DynamicSchema,
    const Prefix extends string = "",
    const Overwrite extends boolean = false,
    const Custom extends Readonly<Record<string, string | GenAiAttrSpec>> | undefined = undefined,
  >(
    opts?: WithGenAiAttrsOptions<Prefix, Overwrite, Custom>,
  ): FrameFn<S, WithGenAiAttrsSchema<S, Prefix, Overwrite, Custom>>;
} = /* @__PURE__ */ dualFrame(
  "genai.withGenAiAttrs",
  "attrs prefix ttftUnit overwrite custom",
  <
    S extends Schema = DynamicSchema,
    const Prefix extends string = "",
    const Overwrite extends boolean = false,
    const Custom extends Readonly<Record<string, string | GenAiAttrSpec>> | undefined = undefined,
  >(
    opts: WithGenAiAttrsOptions<Prefix, Overwrite, Custom> = {},
  ): FrameFn<S, WithGenAiAttrsSchema<S, Prefix, Overwrite, Custom>> => {
    const explicitAttrs = opts.attrs !== undefined;
    const attrsCol = ident(opts.attrs ?? "SpanAttributes");
    const prefix = requirePrefix(opts.prefix, "genai.withGenAiAttrs");
    const ttftScale = unitScale(opts.ttftUnit, "ms", "genai.withGenAiAttrs");
    const overwrite = requireBool(opts.overwrite, false, "genai.withGenAiAttrs", "overwrite");

    const baseAttrs: readonly ResolvedAttr[] = [
      { outCol: ident(`${prefix}model`), key: "gen_ai.request.model", type: "string", scale: 1 },
      { outCol: ident(`${prefix}system`), key: "gen_ai.system", type: "string", scale: 1 },
      { outCol: ident(`${prefix}operation`), key: "gen_ai.operation.name", type: "string", scale: 1 },
      { outCol: ident(`${prefix}input_tokens`), key: "gen_ai.usage.input_tokens", type: "int", scale: 1 },
      { outCol: ident(`${prefix}output_tokens`), key: "gen_ai.usage.output_tokens", type: "int", scale: 1 },
      { outCol: ident(`${prefix}cached_tokens`), key: "gen_ai.usage.cache_read_input_tokens", type: "int", scale: 1 },
      { outCol: ident(`${prefix}finish_reasons`), key: "gen_ai.response.finish_reasons", type: "string", scale: 1 },
      { outCol: ident(`${prefix}ttft_ms`), key: "gen_ai.server.time_to_first_token", type: "float", scale: ttftScale },
    ];
    const customAttrs = parseCustomAttrs(opts.custom, prefix);
    const allAttrs: ResolvedAttr[] = [...baseAttrs];
    const byName = new Map<string, number>(allAttrs.map((a, i) => [a.outCol, i]));
    for (const ca of customAttrs) {
      const idx = byName.get(ca.outCol);
      if (idx !== undefined) allAttrs[idx] = ca;
      else {
        byName.set(ca.outCol, allAttrs.length);
        allAttrs.push(ca);
      }
    }

    return ((frame: Frame<S>) => {
      requireFrame(frame, "genai.withGenAiAttrs");
      const cols = frameColsOf(frame);
      const colNames = new Set(cols.map((c) => c.name));

      if (cols.length > 0 && !colNames.has(attrsCol)) {
        if (explicitAttrs) {
          requireCol(frame, attrsCol, { caller: "genai.withGenAiAttrs", label: "attrs" });
        }
        const alreadyFlattened = allAttrs.some((a) => colNames.has(a.outCol));
        if (alreadyFlattened) {
          const missing = allAttrs.filter((a) => !colNames.has(a.outCol));
          if (missing.length === 0) return (frame as Frame<S>).untyped();
          return (frame as Frame<S>).untyped().assign(() => {
            const rec: Record<string, C.RowValue> = {};
            for (const spec of missing) {
              rec[spec.outCol] =
                spec.type === "string"
                  ? lit(null, t.Nullable(t.String))
                  : spec.type === "int"
                    ? lit(null, t.Nullable(t.Int64))
                    : lit(null, t.Nullable(t.Float64));
            }
            return rec;
          });
        }
        requireCol(frame, attrsCol, { caller: "genai.withGenAiAttrs", label: "attrs" });
      }

      if (cols.length > 0) {
        const attrsInfo = cols.find((c) => c.name === attrsCol)!;
        if (attrsInfo.rt.kind !== "map" && attrsInfo.rt.kind !== "any") {
          fail(
            "E-TYPE",
            `genai.withGenAiAttrs({ attrs: ${JSON.stringify(attrsCol)} }) requires a Map column, got ${attrsInfo.rt.text || attrsInfo.rt.kind}.`,
          );
        }
      }

      const toExtract = overwrite ? allAttrs : allAttrs.filter((a) => !colNames.has(a.outCol));
      if (toExtract.length === 0) return (frame as Frame<S>).untyped();

      return (frame as Frame<S>).untyped().assign((r) => {
        const mapExpr = r[attrsCol] as unknown as { at(k: string): Expr<TStr, true> };
        const rec: Record<string, C.RowValue> = {};
        for (const spec of toExtract) {
          const raw = mapExpr.at(spec.key);
          if (spec.type === "string") {
            rec[spec.outCol] = raw;
          } else {
            const trimmed = raw.str.trim();
            if (spec.type === "int") {
              const flt = trimmed.tryCast(t.Float64).finiteOrNull();
              const trunc = when(flt.ge(0), flt.floor(), flt.ceil());
              rec[spec.outCol] = trimmed.tryCast(t.Int64).fillNull(trunc.tryCast(t.Int64));
            } else {
              const flt = trimmed.tryCast(t.Float64).finiteOrNull();
              rec[spec.outCol] = spec.scale === 1 ? flt : flt.mul(spec.scale);
            }
          }
        }
        return rec;
      });
    }) as unknown as FrameFn<S, WithGenAiAttrsSchema<S, Prefix, Overwrite, Custom>>;
  },
);

// ---------------------------------------------------------------------------
// 3. Token Usage & Cache Hit Rate (`tokenUsage`)
// ---------------------------------------------------------------------------

/**
 * Aggregate LLM calls, `input_tokens`, `output_tokens`, `cached_tokens`, `total_tokens`,
 * zero-guarded `cache_hit_rate` (`cached / input`), `avg_input_tokens`, `avg_output_tokens`,
 * and `error_rate` grouped by `model` (plus optional `by` dimensions and `every` time bucket).
 */
export const tokenUsage: {
  <
    F extends FrameLike,
    const Model extends string = "model",
    const BucketAs extends string = "bucket",
    const Every extends FixedDurationInput | undefined = undefined,
    const By extends string | readonly string[] | undefined = undefined,
  >(
    frame: F,
    opts?: TokenUsageOptions<Model, BucketAs, Every, By>,
  ): SameFrame<F, TokenUsageSchema<SchemaOfFrame<F>, Model, BucketAs, Every, By>>;
  <
    S extends Schema = DynamicSchema,
    const Model extends string = "model",
    const BucketAs extends string = "bucket",
    const Every extends FixedDurationInput | undefined = undefined,
    const By extends string | readonly string[] | undefined = undefined,
  >(
    opts?: TokenUsageOptions<Model, BucketAs, Every, By>,
  ): FrameFn<S, TokenUsageSchema<S, Model, BucketAs, Every, By>>;
} = /* @__PURE__ */ dualFrame(
  "genai.tokenUsage",
  "model inputTokens outputTokens cachedTokens status errorCode time on every tz bucketAs by",
  <
    S extends Schema = DynamicSchema,
    const Model extends string = "model",
    const BucketAs extends string = "bucket",
    const Every extends FixedDurationInput | undefined = undefined,
    const By extends string | readonly string[] | undefined = undefined,
  >(
    opts: TokenUsageOptions<Model, BucketAs, Every, By> = {},
  ): FrameFn<S, TokenUsageSchema<S, Model, BucketAs, Every, By>> => {
    const modelCol = ident(opts.model ?? "model");
    const inCol = ident(opts.inputTokens ?? "input_tokens");
    const outCol = ident(opts.outputTokens ?? "output_tokens");
    const explicitCached = opts.cachedTokens !== undefined ? ident(opts.cachedTokens) : undefined;
    const explicitStatus = opts.status !== undefined ? ident(opts.status) : undefined;
    const errorCodes = requireErrorCode(opts.errorCode, "genai.tokenUsage");
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "genai.tokenUsage", "time");
    const tz = requireTz(opts.tz, "genai.tokenUsage");
    const bucketCol = ident(opts.bucketAs ?? "bucket");
    const byCols = dedupe(strListOf(opts.by, "genai.tokenUsage", "by"));

    let everyDurNs: bigint | undefined;
    if (opts.every !== undefined) {
      const dur = fixedDuration(opts.every);
      everyDurNs = BigInt(dur.ns);
      if (everyDurNs <= 0n) fail("E-TYPE", "genai.tokenUsage({ every }) must be a positive duration.");
    }

    return ((frame: Frame<S>) => {
      requireFrame(frame, "genai.tokenUsage");
      const timeCol = resolveTimeCol(frame, explicitTime, "Timestamp");
      requireCol(frame, modelCol, { caller: "genai.tokenUsage", label: "model" });
      requireCol(frame, inCol, { numeric: true, caller: "genai.tokenUsage", label: "inputTokens" });
      requireCol(frame, outCol, { numeric: true, caller: "genai.tokenUsage", label: "outputTokens" });
      const cachedCol = optionalCol(frame, explicitCached, "cached_tokens", {
        numeric: true,
        caller: "genai.tokenUsage",
        label: "cachedTokens",
      });
      const statusCol = optionalCol(frame, explicitStatus, "StatusCode", {
        caller: "genai.tokenUsage",
        label: "status",
      });
      for (const c of byCols) requireCol(frame, c, { caller: "genai.tokenUsage", label: "by" });

      let prepared: Frame<DynamicSchema> = (frame as Frame<S>).untyped();
      if (opts.every !== undefined && everyDurNs !== undefined) {
        const timeRt = requireTemporalCol(frame, timeCol, "genai.tokenUsage", "time");
        if (timeRt?.kind === "date" && everyDurNs < DAY_NS) {
          fail("E-TYPE", `genai.tokenUsage({ every: ${JSON.stringify(opts.every)} }) requires a DateTime/DateTime64 column for sub-day buckets.`);
        }
        prepared = prepared.assign((r) => ({
          [bucketCol]: floorExpr(r[timeCol]!, opts.every!, everyDurNs!, timeRt, tz),
        }));
      }

      const groupKeys = dedupe([...(opts.every !== undefined ? [bucketCol] : []), modelCol, ...byCols]);
      const errTmp = "__genai_err_cnt";

      const grouped = prepared.groupBy(groupKeys).agg((r) => {
        const calls = count();
        const inSum = r[inCol]!.cast(t.Float64).sum();
        const outSum = r[outCol]!.cast(t.Float64).sum();
        const cachedSum = cachedCol ? r[cachedCol]!.cast(t.Float64).sum() : lit(0, t.Float64).sum();
        const errs = statusCol
          ? count().where(errorPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCodes))
          : count().where(lit(false, t.Bool));
        return {
          calls,
          input_tokens: inSum,
          output_tokens: outSum,
          cached_tokens: cachedSum,
          [errTmp]: errs,
        };
      });

      const withDerived = withOptionalRoles(
        grouped
          .assign((r) => {
            const calls = r["calls"]!.cast(t.Float64);
            const inTok = r["input_tokens"]!.cast(t.Float64);
            const outTok = r["output_tokens"]!.cast(t.Float64);
            const cachedTok = r["cached_tokens"]!.cast(t.Float64);
            const errs = r[errTmp]!.cast(t.Float64);
            return {
              total_tokens: inTok.add(outTok),
              cache_hit_rate: when([[inTok.gt(0), cachedTok.div(inTok)]], lit(0, t.Float64)),
              avg_input_tokens: when([[calls.gt(0), inTok.div(calls)]], lit(0, t.Float64)),
              avg_output_tokens: when([[calls.gt(0), outTok.div(calls)]], lit(0, t.Float64)),
              error_rate: when([[calls.gt(0), errs.div(calls)]], lit(0, t.Float64)),
            };
          })
          .drop(errTmp),
        {
          measures: Object.freeze([
            Object.freeze(["calls", additiveRole()] as const),
            Object.freeze(["input_tokens", additiveRole({ unit: "tokens" })] as const),
            Object.freeze(["output_tokens", additiveRole({ unit: "tokens" })] as const),
            Object.freeze(["cached_tokens", additiveRole({ unit: "tokens" })] as const),
            Object.freeze(["total_tokens", additiveRole({ unit: "tokens" })] as const),
            Object.freeze(["cache_hit_rate", ratioRole("cached_tokens", "input_tokens")] as const),
            Object.freeze(["avg_input_tokens", ratioRole("input_tokens", "calls")] as const),
            Object.freeze(["avg_output_tokens", ratioRole("output_tokens", "calls")] as const),
            Object.freeze(["error_rate", nonAdditiveRole("Error rate is a ratio and cannot be summed or averaged across groups.")] as const),
          ]),
        },
      );

      return sortBySpecs(withDerived, groupKeys.map((k) => asc(k)));
    }) as unknown as FrameFn<S, TokenUsageSchema<S, Model, BucketAs, Every, By>>;
  },
);

// ---------------------------------------------------------------------------
// 4. Causal Versioned Cost Attribution (`costAttribution`)
// ---------------------------------------------------------------------------

const COST_ATTR_OPTION_KEYS = [
  "model",
  "pricingModel",
  "time",
  "on",
  "effectiveAt",
  "inputTokens",
  "outputTokens",
  "cachedTokens",
  "cacheWriteTokens",
  "cacheSemantics",
  "inputPer1m",
  "outputPer1m",
  "cacheReadPer1m",
  "cacheWritePer1m",
  "how",
  "currency",
  "currencyColumn",
  "summarize",
  "by",
  "tieBreak",
] as const;

interface ParsedCostAttrOpts {
  readonly modelCol: string;
  readonly pricingModelCol: string;
  readonly explicitTime: string | undefined;
  readonly effectiveAt: string | undefined;
  readonly inTokCol: string;
  readonly outTokCol: string;
  readonly explicitCachedTok: string | undefined;
  readonly explicitCacheWriteTok: string | undefined;
  readonly cacheSemantics: GenAiCacheSemantics;
  readonly inRateCol: string;
  readonly outRateCol: string;
  readonly explicitCacheRate: string | undefined;
  readonly explicitCacheWriteRateCol: string | undefined;
  readonly fixedCacheWriteRate: number | undefined;
  readonly how: "left" | "inner";
  readonly currency: string | undefined;
  readonly currencyColumn: string | undefined;
  readonly summarize: boolean;
  readonly byCols: readonly string[];
  readonly tieBreak: "unique" | readonly string[] | undefined;
}

function parseCostAttributionOpts(opts: CostAttributionOptions<any, any, any, any, any>): ParsedCostAttrOpts {
  const modelCol = ident(opts.model ?? "model");
  const pricingModelCol = ident(opts.pricingModel ?? opts.model ?? "model");
  const explicitTime = resolveTimeAlias(opts.on, opts.time, "genai.costAttribution", "time");
  const inTokCol = ident(opts.inputTokens ?? "input_tokens");
  const outTokCol = ident(opts.outputTokens ?? "output_tokens");
  const explicitCachedTok = opts.cachedTokens !== undefined ? ident(opts.cachedTokens) : undefined;
  const explicitCacheWriteTok = opts.cacheWriteTokens !== undefined ? ident(opts.cacheWriteTokens) : undefined;
  const cacheSemantics: GenAiCacheSemantics = opts.cacheSemantics ?? "subset";
  if (cacheSemantics !== "subset" && cacheSemantics !== "disjoint") {
    fail(
      "E-TYPE",
      `genai.costAttribution({ cacheSemantics }) must be "subset" or "disjoint", got ${JSON.stringify(cacheSemantics)}.`,
    );
  }
  const inRateCol = ident(opts.inputPer1m ?? "input_per_1m");
  const outRateCol = ident(opts.outputPer1m ?? "output_per_1m");
  const explicitCacheRate = opts.cacheReadPer1m !== undefined ? ident(opts.cacheReadPer1m) : undefined;

  let explicitCacheWriteRateCol: string | undefined;
  let fixedCacheWriteRate: number | undefined;
  if (opts.cacheWritePer1m !== undefined) {
    if (typeof opts.cacheWritePer1m === "number") {
      if (!Number.isFinite(opts.cacheWritePer1m) || opts.cacheWritePer1m < 0) {
        fail(
          "E-TYPE",
          `genai.costAttribution({ cacheWritePer1m }) must be a non-negative finite number, got ${String(opts.cacheWritePer1m)}.`,
        );
      }
      fixedCacheWriteRate = opts.cacheWritePer1m;
    } else if (typeof opts.cacheWritePer1m === "string") {
      explicitCacheWriteRateCol = ident(opts.cacheWritePer1m);
    } else {
      fail("E-TYPE", "genai.costAttribution({ cacheWritePer1m }) must be a non-negative number or column name string.");
    }
  }

  const how = opts.how ?? "left";
  if (how !== "left" && how !== "inner") {
    fail("E-TYPE", `genai.costAttribution({ how }) must be "left" or "inner", got ${JSON.stringify(how)}.`);
  }
  if (opts.currency !== undefined && typeof opts.currency !== "string") {
    fail("E-TYPE", "genai.costAttribution({ currency }) must be a string.");
  }
  const currencyColumn = opts.currencyColumn !== undefined ? ident(opts.currencyColumn) : undefined;
  const summarize = requireBool(opts.summarize, false, "genai.costAttribution", "summarize");
  const baseByCols = opts.by !== undefined ? strListOf(opts.by, "genai.costAttribution", "by") : [modelCol];
  const byCols = dedupe(summarize && currencyColumn !== undefined ? [...baseByCols, currencyColumn] : baseByCols);

  let tieBreak: "unique" | readonly string[] | undefined;
  if (opts.tieBreak !== undefined) {
    if (opts.tieBreak === "unique") {
      tieBreak = "unique";
    } else {
      const tbList = strListOf(opts.tieBreak, "genai.costAttribution", "tieBreak");
      if (tbList.length === 0) fail("E-TYPE", "genai.costAttribution({ tieBreak }) cannot be empty.");
      tieBreak = tbList;
    }
  }

  return {
    modelCol,
    pricingModelCol,
    explicitTime,
    effectiveAt: opts.effectiveAt,
    inTokCol,
    outTokCol,
    explicitCachedTok,
    explicitCacheWriteTok,
    cacheSemantics,
    inRateCol,
    outRateCol,
    explicitCacheRate,
    explicitCacheWriteRateCol,
    fixedCacheWriteRate,
    how,
    currency: opts.currency,
    currencyColumn,
    summarize,
    byCols,
    tieBreak,
  };
}

function buildCostAttribution(spans: AnyFrame, pricing: AnyFrame, parsed: ParsedCostAttrOpts): Frame<DynamicSchema> {
  requireFrame(spans, "genai.costAttribution", "spans");
  requireFrame(pricing, "genai.costAttribution", "pricing");

  const {
    modelCol,
    pricingModelCol,
    explicitTime,
    effectiveAt,
    inTokCol,
    outTokCol,
    explicitCachedTok,
    explicitCacheWriteTok,
    cacheSemantics,
    inRateCol,
    outRateCol,
    explicitCacheRate,
    explicitCacheWriteRateCol,
    fixedCacheWriteRate,
    how,
    currency,
    currencyColumn,
    summarize,
    byCols,
    tieBreak,
  } = parsed;

  const timeCol = resolveTimeCol(spans, explicitTime, "Timestamp");
  const effectiveAtCol = resolveTimeCol(pricing, effectiveAt, "effective_at");

  requireCol(spans, modelCol, { caller: "genai.costAttribution", label: "model" });
  requireTemporalCol(spans, timeCol, "genai.costAttribution", "time");
  requireCol(spans, inTokCol, { numeric: true, caller: "genai.costAttribution", label: "inputTokens" });
  requireCol(spans, outTokCol, { numeric: true, caller: "genai.costAttribution", label: "outputTokens" });
  const cachedTokCol = optionalCol(spans, explicitCachedTok, "cached_tokens", {
    numeric: true,
    caller: "genai.costAttribution",
    label: "cachedTokens",
  });
  const cacheWriteTokCol = optionalCol(spans, explicitCacheWriteTok, "cache_write_tokens", {
    numeric: true,
    caller: "genai.costAttribution",
    label: "cacheWriteTokens",
  });
  if (currencyColumn !== undefined) {
    requireCol(spans, currencyColumn, { caller: "genai.costAttribution", label: "currencyColumn" });
  }
  if (summarize) {
    for (const c of byCols) requireCol(spans, c, { caller: "genai.costAttribution", label: "by" });
  }

  requireCol(pricing, pricingModelCol, { caller: "genai.costAttribution", label: "pricingModel" });
  requireTemporalCol(pricing, effectiveAtCol, "genai.costAttribution", "effectiveAt");
  requireCol(pricing, inRateCol, { numeric: true, caller: "genai.costAttribution", label: "inputPer1m" });
  requireCol(pricing, outRateCol, { numeric: true, caller: "genai.costAttribution", label: "outputPer1m" });
  const cacheRateCol = optionalCol(pricing, explicitCacheRate, "cache_read_per_1m", {
    numeric: true,
    caller: "genai.costAttribution",
    label: "cacheReadPer1m",
  });
  const cacheWriteRateCol =
    fixedCacheWriteRate === undefined
      ? optionalCol(pricing, explicitCacheWriteRateCol, "cache_write_per_1m", {
          numeric: true,
          caller: "genai.costAttribution",
          label: "cacheWritePer1m",
        })
      : undefined;

  const sEff = "__genai_p_eff";
  const sInRate = "__genai_p_in";
  const sOutRate = "__genai_p_out";
  const sCacheRate = "__genai_p_cache";
  const sCacheWriteRate = "__genai_p_cache_write";
  const extraTieCols: string[] = [];
  let resolvedTieBreak: "unique" | string | readonly string[] = [sInRate, sOutRate];
  if (tieBreak !== undefined) {
    if (tieBreak === "unique") {
      resolvedTieBreak = "unique";
    } else {
      const mapped: string[] = [];
      for (let i = 0; i < tieBreak.length; i++) {
        const tbCol = tieBreak[i]!;
        requireCol(pricing, tbCol, { caller: "genai.costAttribution", label: "tieBreak" });
        const alias = `__genai_p_tb_${i}`;
        extraTieCols.push(tbCol);
        mapped.push(alias);
      }
      resolvedTieBreak = mapped;
    }
  }

  const pricingPrepared = (pricing as Frame<DynamicSchema>).untyped().select((r) => {
    const rec: Record<string, C.RowValue> = {
      [modelCol]: r[pricingModelCol]!,
      [sEff]: r[effectiveAtCol]!,
      [sInRate]: r[inRateCol]!.cast(t.Float64),
      [sOutRate]: r[outRateCol]!.cast(t.Float64),
      ...(cacheRateCol ? { [sCacheRate]: r[cacheRateCol]!.cast(t.Float64) } : {}),
      ...(cacheWriteRateCol ? { [sCacheWriteRate]: r[cacheWriteRateCol]!.cast(t.Float64) } : {}),
    };
    for (let i = 0; i < extraTieCols.length; i++) {
      rec[`__genai_p_tb_${i}`] = r[extraTieCols[i]!]!;
    }
    return rec;
  });
  const pricingPreparedRoled = withOptionalRoles(pricingPrepared, {
    eventTime: sEff,
    ...(resolvedTieBreak === "unique" ? { entityKeys: Object.freeze([modelCol]), uniqueOrder: true as const } : {}),
  });

  const spansPrepared = withOptionalRoles((spans as unknown as Frame<DynamicSchema>).untyped(), {
    eventTime: timeCol,
  });

  const joined = spansPrepared.asofJoin(pricingPreparedRoled, {
    on: [modelCol],
    time: [timeCol, sEff] as never,
    direction: "backward",
    allowExact: true,
    how,
    tieBreak: resolvedTieBreak,
  });

  const costExtra = {
    ...(currency !== undefined ? { currency } : {}),
    ...(currencyColumn !== undefined ? { currencyColumn } : {}),
  };

  const withCosts = joined.assign((r) => {
    const inTok = r[inTokCol]!.fillNull(0).cast(t.Float64);
    const outTok = r[outTokCol]!.fillNull(0).cast(t.Float64);
    const cacheTok = cachedTokCol ? r[cachedTokCol]!.fillNull(0).cast(t.Float64) : lit(0, t.Float64);
    const cacheWriteTok = cacheWriteTokCol ? r[cacheWriteTokCol]!.fillNull(0).cast(t.Float64) : lit(0, t.Float64);
    const totalCacheTok = cacheTok.add(cacheWriteTok);
    const uncachedIn =
      cacheSemantics === "disjoint"
        ? inTok
        : when([[inTok.gt(totalCacheTok), inTok.sub(totalCacheTok)]], lit(0, t.Float64));
    const inRate = r[sInRate]!.cast(t.Float64);
    const outRate = r[sOutRate]!.cast(t.Float64);
    const cacheRate = cacheRateCol
      ? when([[r[sCacheRate]!.notNull(), r[sCacheRate]!.cast(t.Float64)]], inRate)
      : inRate;
    const cacheWriteRate =
      fixedCacheWriteRate !== undefined
        ? lit(fixedCacheWriteRate, t.Float64)
        : cacheWriteRateCol
          ? when([[r[sCacheWriteRate]!.notNull(), r[sCacheWriteRate]!.cast(t.Float64)]], inRate)
          : inRate;
    const inCost = uncachedIn.mul(inRate).div(1_000_000);
    const outCost = outTok.mul(outRate).div(1_000_000);
    const cacheReadCost = when([[inRate.notNull(), cacheTok.mul(cacheRate).div(1_000_000)]], lit(null, t.Float64));
    const cacheWriteCost = when([[inRate.notNull(), cacheWriteTok.mul(cacheWriteRate).div(1_000_000)]], lit(null, t.Float64));
    const cacheCost = cacheReadCost.add(cacheWriteCost);
    const savings = when(
      [
        [
          inRate.notNull(),
          cacheTok.mul(inRate.sub(cacheRate)).add(cacheWriteTok.mul(inRate.sub(cacheWriteRate))).div(1_000_000),
        ],
      ],
      lit(null, t.Float64),
    );
    return {
      input_cost: inCost,
      output_cost: outCost,
      cache_cost: cacheCost,
      total_cost: inCost.add(outCost).add(cacheCost),
      cache_savings: savings,
    };
  });

  const dropCols = [
    sEff,
    sInRate,
    sOutRate,
    ...(cacheRateCol ? [sCacheRate] : []),
    ...(cacheWriteRateCol ? [sCacheWriteRate] : []),
    ...extraTieCols.map((_, i) => `__genai_p_tb_${i}`),
  ];

  const cleaned = withCosts.drop(...dropCols);

  if (!summarize) {
    return withOptionalRoles(cleaned, {
      measures: Object.freeze([
        Object.freeze(["input_cost", additiveRole(costExtra)] as const),
        Object.freeze(["output_cost", additiveRole(costExtra)] as const),
        Object.freeze(["cache_cost", additiveRole(costExtra)] as const),
        Object.freeze(["total_cost", additiveRole(costExtra)] as const),
        Object.freeze(["cache_savings", additiveRole(costExtra)] as const),
      ]),
    });
  }

  const pricedTmp = "__genai_priced_calls";
  const aggSpec = (r: C.RowOf<DynamicSchema>) => ({
    calls: count(),
    [pricedTmp]: count().where(r["total_cost"]!.notNull()),
    input_tokens: r[inTokCol]!.fillNull(0).cast(t.Float64).sum(),
    output_tokens: r[outTokCol]!.fillNull(0).cast(t.Float64).sum(),
    cached_tokens: cachedTokCol ? r[cachedTokCol]!.fillNull(0).cast(t.Float64).sum() : lit(0, t.Float64).sum(),
    ...(cacheWriteTokCol
      ? { cache_write_tokens: r[cacheWriteTokCol]!.fillNull(0).cast(t.Float64).sum() }
      : {}),
    input_cost: r["input_cost"]!.cast(t.Float64).sum(),
    output_cost: r["output_cost"]!.cast(t.Float64).sum(),
    cache_cost: r["cache_cost"]!.cast(t.Float64).sum(),
    total_cost: r["total_cost"]!.cast(t.Float64).sum(),
    cache_savings: r["cache_savings"]!.cast(t.Float64).sum(),
  });

  const grouped = cleaned.groupBy(byCols).agg(aggSpec);

  const summary = grouped
    .assign((r) => {
      const priced = r[pricedTmp]!.cast(t.Float64);
      const hasPriced = priced.gt(0);
      const safePriced = when([[hasPriced, priced]], lit(1, t.Float64));
      const totalCost = r["total_cost"]!.cast(t.Float64);
      return {
        input_cost: when([[hasPriced, r["input_cost"]!.cast(t.Float64)]], lit(null, t.Float64)),
        output_cost: when([[hasPriced, r["output_cost"]!.cast(t.Float64)]], lit(null, t.Float64)),
        cache_cost: when([[hasPriced, r["cache_cost"]!.cast(t.Float64)]], lit(null, t.Float64)),
        total_cost: when([[hasPriced, totalCost]], lit(null, t.Float64)),
        cache_savings: when([[hasPriced, r["cache_savings"]!.cast(t.Float64)]], lit(null, t.Float64)),
        cost_per_call: when([[hasPriced, totalCost.div(safePriced)]], lit(null, t.Float64)),
      };
    })
    .drop(pricedTmp);

  const roledSummary = withOptionalRoles(summary, {
    measures: Object.freeze([
      Object.freeze(["calls", additiveRole()] as const),
      Object.freeze(["input_tokens", additiveRole({ unit: "tokens" })] as const),
      Object.freeze(["output_tokens", additiveRole({ unit: "tokens" })] as const),
      Object.freeze(["cached_tokens", additiveRole({ unit: "tokens" })] as const),
      ...(cacheWriteTokCol
        ? [Object.freeze(["cache_write_tokens", additiveRole({ unit: "tokens" })] as const)]
        : []),
      Object.freeze(["input_cost", additiveRole(costExtra)] as const),
      Object.freeze(["output_cost", additiveRole(costExtra)] as const),
      Object.freeze(["cache_cost", additiveRole(costExtra)] as const),
      Object.freeze(["total_cost", additiveRole(costExtra)] as const),
      Object.freeze(["cache_savings", additiveRole(costExtra)] as const),
      Object.freeze(["cost_per_call", nonAdditiveRole("Average cost per call is a ratio and cannot be summed or re-averaged.")] as const),
    ]),
  });

  return byCols.length > 0
    ? sortBySpecs(roledSummary, [desc("total_cost"), ...byCols.map((c) => asc(c))])
    : roledSummary;
}

/**
 * Join LLM `spans` to a versioned model `pricing` table (`model`, `effective_at`, `input_per_1m`, `output_per_1m`,
 * optional `cache_read_per_1m` and `cache_write_per_1m`) via causal backward `asofJoin` (`checkCausal().ok === true`), computing per-span
 * `input_cost`, `output_cost`, `cache_cost`, `total_cost`, and `cache_savings` (or aggregated by `by` when
 * `summarize: true`) with currency and non-additive roles preserved.
 *
 * Supports both direct `costAttribution(spans, pricing, opts?)` and curried `spans.pipe(costAttribution(pricing, opts?))`.
 */
export const costAttribution: CostAttributionFn = /* @__PURE__ */ takes(
  "genai.costAttribution",
  "3 model pricingModel time on effectiveAt inputTokens outputTokens cachedTokens cacheWriteTokens cacheSemantics inputPer1m outputPer1m cacheReadPer1m cacheWritePer1m how currency currencyColumn summarize by tieBreak",
  ((...args: readonly unknown[]): unknown => {
    if (args.length === 0) {
      requireFrame(undefined, "genai.costAttribution", "spans");
    }
    if (args.length === 1) {
      const pricing = requireFrame(args[0], "genai.costAttribution", "pricing");
      const parsed = parseCostAttributionOpts({});
      return (spans: AnyFrame) => buildCostAttribution(spans, pricing, parsed);
    }
    if (args.length === 2) {
      if (isFrameLike(args[1])) {
        return buildCostAttribution(args[0] as AnyFrame, args[1] as AnyFrame, parseCostAttributionOpts({}));
      }
      if (args[1] === undefined || isPlainRecord(args[1])) {
        const pricing = requireFrame(args[0], "genai.costAttribution", "pricing");
        const opts = (args[1] === undefined ? {} : given(args[1], "genai.costAttribution", ...COST_ATTR_OPTION_KEYS)) as CostAttributionOptions;
        const parsed = parseCostAttributionOpts(opts);
        return (spans: AnyFrame) => buildCostAttribution(spans, pricing, parsed);
      }
      requireFrame(args[1], "genai.costAttribution", "pricing");
    }
    const parsed = parseCostAttributionOpts((args[2] ?? {}) as CostAttributionOptions);
    return buildCostAttribution(args[0] as AnyFrame, args[1] as AnyFrame, parsed);
  }) as (...args: never[]) => unknown,
) as unknown as CostAttributionFn;

// ---------------------------------------------------------------------------
// 5. Latency & Throughput Metrics (`latencyMetrics`)
// ---------------------------------------------------------------------------

/**
 * Compute LLM latency percentiles (`duration_p50_ms`, `duration_p95_ms`, `duration_p99_ms`),
 * optional time-to-first-token percentiles (`ttft_p50_ms`, `ttft_p95_ms`), and zero-guarded
 * decode throughput `tokens_per_sec`, with all latency/throughput outputs tagged `nonAdditive`.
 */
export const latencyMetrics: {
  <
    F extends FrameLike,
    const By extends string | readonly string[] | undefined = undefined,
    const BucketAs extends string = "bucket",
    const Every extends FixedDurationInput | undefined = undefined,
    const Quantiles extends readonly number[] | undefined = undefined,
    const Ttft extends string | undefined = undefined,
    const Model extends string = "model",
  >(
    frame: F,
    opts?: LatencyMetricsOptions<By, BucketAs, Every, Quantiles, Ttft, Model>,
  ): SameFrame<F, LatencyMetricsSchema<SchemaOfFrame<F>, By, BucketAs, Every, Quantiles, Ttft, Model>>;
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const BucketAs extends string = "bucket",
    const Every extends FixedDurationInput | undefined = undefined,
    const Quantiles extends readonly number[] | undefined = undefined,
    const Ttft extends string | undefined = undefined,
    const Model extends string = "model",
  >(
    opts?: LatencyMetricsOptions<By, BucketAs, Every, Quantiles, Ttft, Model>,
  ): FrameFn<S, LatencyMetricsSchema<S, By, BucketAs, Every, Quantiles, Ttft, Model>>;
} = /* @__PURE__ */ dualFrame(
  "genai.latencyMetrics",
  "model duration durationUnit outputTokens ttft ttftUnit by time on every tz bucketAs quantiles approx",
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const BucketAs extends string = "bucket",
    const Every extends FixedDurationInput | undefined = undefined,
    const Quantiles extends readonly number[] | undefined = undefined,
    const Ttft extends string | undefined = undefined,
    const Model extends string = "model",
  >(
    opts: LatencyMetricsOptions<By, BucketAs, Every, Quantiles, Ttft, Model> = {},
  ): FrameFn<S, LatencyMetricsSchema<S, By, BucketAs, Every, Quantiles, Ttft, Model>> => {
    if (opts.model !== undefined && opts.by !== undefined) {
      fail("E-TYPE", "genai.latencyMetrics() accepts at most one of `model` or `by`, not both.", {
        suggestion: "Pass `by: [...]` with all desired grouping columns (including your model column), or omit `by` to group solely by `model`.",
      });
    }
    const modelCol = ident(opts.model ?? "model");
    const durationCol = ident(opts.duration ?? "Duration");
    const durationUnit = opts.durationUnit ?? "ns";
    unitScale(durationUnit, "ns", "genai.latencyMetrics");
    const outTokCol = ident(opts.outputTokens ?? "output_tokens");
    const explicitTtft = opts.ttft !== undefined ? ident(opts.ttft) : undefined;
    const ttftUnit = opts.ttftUnit ?? "ms";
    unitScale(ttftUnit, "ms", "genai.latencyMetrics");
    const byCols = opts.by !== undefined ? dedupe(strListOf(opts.by, "genai.latencyMetrics", "by")) : [modelCol];
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "genai.latencyMetrics", "time");
    const tz = requireTz(opts.tz, "genai.latencyMetrics");
    const bucketCol = ident(opts.bucketAs ?? "bucket");
    const approx = requireBool(opts.approx, false, "genai.latencyMetrics", "approx");
    const durQuantiles = resolveQuantileSpecs(opts.quantiles, [0.5, 0.95, 0.99], "genai.latencyMetrics");
    const ttftQuantiles = resolveQuantileSpecs(opts.quantiles, [0.5, 0.95], "genai.latencyMetrics");

    let everyDurNs: bigint | undefined;
    if (opts.every !== undefined) {
      const dur = fixedDuration(opts.every);
      everyDurNs = BigInt(dur.ns);
      if (everyDurNs <= 0n) fail("E-TYPE", "genai.latencyMetrics({ every }) must be a positive duration.");
    }

    return ((frame: Frame<S>) => {
      requireFrame(frame, "genai.latencyMetrics");
      const timeCol = resolveTimeCol(frame, explicitTime, "Timestamp");
      requireCol(frame, durationCol, { numeric: true, caller: "genai.latencyMetrics", label: "duration" });
      requireCol(frame, outTokCol, { numeric: true, caller: "genai.latencyMetrics", label: "outputTokens" });
      const ttftCol = optionalCol(frame, explicitTtft, "ttft_ms", {
        numeric: true,
        caller: "genai.latencyMetrics",
        label: "ttft",
      });
      for (const c of byCols) requireCol(frame, c, { caller: "genai.latencyMetrics", label: opts.by !== undefined ? "by" : "model" });

      const durTmp = "__genai_dur_ms";
      const ttftTmp = "__genai_ttft_ms";
      const decTmp = "__genai_dec_sec";
      const outTmp = "__genai_out_sum";
      const decSumTmp = "__genai_dec_sum";

      let prepared: Frame<DynamicSchema> = (frame as Frame<S>).untyped();
      let timeRt: RType | undefined;
      if (opts.every !== undefined && everyDurNs !== undefined) {
        timeRt = requireTemporalCol(frame, timeCol, "genai.latencyMetrics", "time");
        if (timeRt?.kind === "date" && everyDurNs < DAY_NS) {
          fail("E-TYPE", `genai.latencyMetrics({ every: ${JSON.stringify(opts.every)} }) requires a DateTime/DateTime64 column for sub-day buckets.`);
        }
      }

      prepared = prepared.assign((r) => {
        const dMs = scaledMsExpr(r[durationCol]!, durationUnit, "ns", "genai.latencyMetrics");
        const rec: Record<string, C.RowValue> = {
          [durTmp]: dMs,
          ...(opts.every !== undefined && everyDurNs !== undefined
            ? { [bucketCol]: floorExpr(r[timeCol]!, opts.every, everyDurNs, timeRt, tz) }
            : {}),
        };
        if (ttftCol) {
          const ttftMs = scaledMsExpr(r[ttftCol]!, ttftUnit, "ms", "genai.latencyMetrics");
          rec[ttftTmp] = ttftMs;
          rec[decTmp] = when(
            [
              [ttftMs.notNull().and(ttftMs.ge(0)).and(dMs.gt(ttftMs)), dMs.sub(ttftMs).div(1000)],
              [ttftMs.isNull().and(dMs.gt(0)), dMs.div(1000)],
            ],
            lit(0, t.Float64),
          );
        } else {
          rec[decTmp] = when([[dMs.gt(0), dMs.div(1000)]], lit(0, t.Float64));
        }
        return rec;
      });

      const groupKeys = dedupe([...(opts.every !== undefined ? [bucketCol] : []), ...byCols]);
      const aggSpec = (r: C.RowOf<DynamicSchema>) => {
        const d = r[durTmp]!.cast(t.Float64);
        const durQObj: Record<string, C.AggValue> = {};
        for (const qs of durQuantiles) {
          durQObj[`duration_${qs.label}_ms`] = approx ? d.quantile(qs.q, { approx: true }) : d.quantile(qs.q);
        }
        const ttftQObj: Record<string, C.AggValue> = {};
        if (ttftCol) {
          const te = r[ttftTmp]!.cast(t.Float64);
          for (const qs of ttftQuantiles) {
            ttftQObj[`ttft_${qs.label}_ms`] = approx ? te.quantile(qs.q, { approx: true }) : te.quantile(qs.q);
          }
        }
        const rec: Record<string, C.AggValue> = {
          calls: count(),
          ...durQObj,
          ...ttftQObj,
          [outTmp]: r[outTokCol]!.fillNull(0).cast(t.Float64).sum().where(r[decTmp]!.gt(0)),
          [decSumTmp]: r[decTmp]!.cast(t.Float64).sum(),
        };
        return rec;
      };

      const grouped = prepared.groupBy(groupKeys).agg(aggSpec);

      const roleMeasures: (readonly [string, Measure])[] = [
        Object.freeze(["calls", additiveRole()] as const),
        ...durQuantiles.map((qs) =>
          Object.freeze([`duration_${qs.label}_ms`, nonAdditiveRole("Duration quantiles cannot be summed or averaged.", "ms")] as const),
        ),
        ...(ttftCol
          ? ttftQuantiles.map((qs) =>
              Object.freeze([`ttft_${qs.label}_ms`, nonAdditiveRole("TTFT quantiles cannot be summed or averaged.", "ms")] as const),
            )
          : []),
        Object.freeze(["tokens_per_sec", nonAdditiveRole("Throughput rate cannot be summed or averaged across groups.", "tokens/s")] as const),
      ];

      const out = grouped
        .assign((r) => {
          const outSum = r[outTmp]!.cast(t.Float64);
          const decSum = r[decSumTmp]!.cast(t.Float64);
          return {
            tokens_per_sec: when([[decSum.gt(0), outSum.div(decSum)]], lit(0, t.Float64)),
          };
        })
        .drop(outTmp, decSumTmp);

      const roled = withOptionalRoles(out, { measures: Object.freeze(roleMeasures) });

      return groupKeys.length > 0 ? sortBySpecs(roled, groupKeys.map((k) => asc(k))) : roled;
    }) as unknown as FrameFn<S, LatencyMetricsSchema<S, By, BucketAs, Every, Quantiles, Ttft, Model>>;
  },
);

// ---------------------------------------------------------------------------
// 6. LLM Judge / Eval Quality Summary (`evalSummary`)
// ---------------------------------------------------------------------------

/**
 * Summarize LLM evaluation/judge scores (`eval_count`, `mean_score`, `pass_rate`, `p10_score`, `p50_score`,
 * `p90_score`, `std_score`) across `by` dimensions (default `["model"]`). Tags all score and rate metrics as
 * `nonAdditive` via `withRoles()` so `rollup()` refuses unsafe re-averaging.
 */
export const evalSummary: {
  <
    F extends FrameLike,
    const By extends string | readonly string[] | undefined = undefined,
    const Model extends string = "model",
  >(
    frame: F,
    opts?: EvalSummaryOptions<By, Model>,
  ): SameFrame<F, EvalSummarySchema<SchemaOfFrame<F>, By, Model>>;
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const Model extends string = "model",
  >(
    opts?: EvalSummaryOptions<By, Model>,
  ): FrameFn<S, EvalSummarySchema<S, By, Model>>;
} = /* @__PURE__ */ dualFrame(
  "genai.evalSummary",
  "model score passThreshold by",
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const Model extends string = "model",
  >(
    opts: EvalSummaryOptions<By, Model> = {},
  ): FrameFn<S, EvalSummarySchema<S, By, Model>> => {
    if (opts.model !== undefined && opts.by !== undefined) {
      fail("E-TYPE", "genai.evalSummary() accepts at most one of `model` or `by`, not both.", {
        suggestion: "Pass `by: [...]` with all desired grouping columns (including your model column), or omit `by` to group solely by `model`.",
      });
    }
    const modelCol = ident(opts.model ?? "model");
    const scoreCol = ident(opts.score ?? "score");
    const passThreshold = opts.passThreshold ?? 0.5;
    if (typeof passThreshold !== "number" || !Number.isFinite(passThreshold)) {
      fail("E-TYPE", `genai.evalSummary({ passThreshold }) must be a finite number, got ${String(passThreshold)}.`);
    }
    const byCols = opts.by !== undefined ? dedupe(strListOf(opts.by, "genai.evalSummary", "by")) : [modelCol];

    return ((frame: Frame<S>) => {
      requireFrame(frame, "genai.evalSummary");
      requireCol(frame, scoreCol, { numeric: true, caller: "genai.evalSummary", label: "score" });
      for (const c of byCols) requireCol(frame, c, { caller: "genai.evalSummary", label: opts.by !== undefined ? "by" : "model" });

      const passTmp = "__genai_pass_cnt";
      const aggSpec = (r: C.RowOf<DynamicSchema>) => {
        const s = r[scoreCol]!.cast(t.Float64);
        return {
          eval_count: count().where(s.notNull()),
          [passTmp]: count().where(s.notNull().and(s.ge(passThreshold))),
          mean_score: s.mean(),
          p10_score: s.quantile(0.1),
          p50_score: s.quantile(0.5),
          p90_score: s.quantile(0.9),
          std_score: s.std(),
        };
      };

      const base = retractNonAdditiveMeasure((frame as Frame<S>).untyped(), scoreCol);
      const grouped = base.groupBy(byCols).agg(aggSpec);

      const out = grouped
        .assign((r) => {
          const n = r["eval_count"]!.cast(t.Float64);
          const p = r[passTmp]!.cast(t.Float64);
          return {
            pass_rate: when([[n.gt(0), p.div(n)]], lit(0, t.Float64)),
          };
        })
        .drop(passTmp);

      const roled = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze(["eval_count", additiveRole()] as const),
          Object.freeze(["mean_score", nonAdditiveRole("Mean evaluation score cannot be re-averaged across groups.")] as const),
          Object.freeze(["pass_rate", nonAdditiveRole("Evaluation pass rate cannot be re-averaged across groups.")] as const),
          Object.freeze(["p10_score", nonAdditiveRole("Score quantile cannot be re-averaged across groups.")] as const),
          Object.freeze(["p50_score", nonAdditiveRole("Score quantile cannot be re-averaged across groups.")] as const),
          Object.freeze(["p90_score", nonAdditiveRole("Score quantile cannot be re-averaged across groups.")] as const),
          Object.freeze(["std_score", nonAdditiveRole("Score standard deviation cannot be re-averaged across groups.")] as const),
        ]),
      });

      return byCols.length > 0 ? sortBySpecs(roled, byCols.map((c) => asc(c))) : roled;
    }) as unknown as FrameFn<S, EvalSummarySchema<S, By, Model>>;
  },
);

// ---------------------------------------------------------------------------
// 7. Multi-Step Agent Trace Tree (`agentTraceTree`)
// ---------------------------------------------------------------------------

/**
 * Aggregate multi-step agent/tool-call spans by `TraceId`: `span_count`, `llm_calls`, `tool_calls`,
 * `max_depth`, `root_operation`, `total_tokens`, `total_duration_ms`, `has_error`, `first_ts`, and `last_ts`.
 */
export const agentTraceTree: {
  <F extends FrameLike, const TraceId extends string | undefined = undefined>(
    frame: F,
    opts?: AgentTraceTreeOptions<TraceId>,
  ): SameFrame<F, AgentTraceTreeSchema<SchemaOfFrame<F>, TraceId, EntityKeysOfFrame<F>>>;
  <S extends Schema = DynamicSchema, const TraceId extends string | undefined = undefined>(
    opts?: AgentTraceTreeOptions<TraceId>,
  ): FrameFn<S, AgentTraceTreeSchema<S, TraceId>>;
} = /* @__PURE__ */ dualFrame(
  "genai.agentTraceTree",
  "traceId spanId parentSpanId time on duration durationUnit operation inputTokens outputTokens status errorCode depth llmOperations toolOperations",
  <
    S extends Schema = DynamicSchema,
    const TraceId extends string | undefined = undefined,
  >(
    opts: AgentTraceTreeOptions<TraceId> = {},
  ): FrameFn<S, AgentTraceTreeSchema<S, TraceId>> => {
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "genai.agentTraceTree", "time");
    const parentCol = ident(opts.parentSpanId ?? "ParentSpanId");
    const durationCol = ident(opts.duration ?? "Duration");
    const durationUnit = opts.durationUnit ?? "ns";
    unitScale(durationUnit, "ns", "genai.agentTraceTree");
    const opCol = ident(opts.operation ?? "operation");
    const explicitInTok = opts.inputTokens !== undefined ? ident(opts.inputTokens) : undefined;
    const explicitOutTok = opts.outputTokens !== undefined ? ident(opts.outputTokens) : undefined;
    const explicitStatus = opts.status !== undefined ? ident(opts.status) : undefined;
    const errorCodes = requireErrorCode(opts.errorCode, "genai.agentTraceTree");
    const explicitDepth = opts.depth !== undefined ? ident(opts.depth) : undefined;
    const llmOps = strArrayOf(opts.llmOperations, DEFAULT_LLM_OPS, "genai.agentTraceTree", "llmOperations");
    const toolOps = strArrayOf(opts.toolOperations, DEFAULT_TOOL_OPS, "genai.agentTraceTree", "toolOperations");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "genai.agentTraceTree");
      const { traceIdCol, spanIdCol } = resolveTraceEntityCols(frame, opts.traceId, opts.spanId);
      const timeCol = resolveTimeCol(frame, explicitTime, "Timestamp");
      requireCol(frame, traceIdCol, { caller: "genai.agentTraceTree", label: "traceId" });
      requireCol(frame, spanIdCol, { caller: "genai.agentTraceTree", label: "spanId" });
      requireCol(frame, parentCol, { caller: "genai.agentTraceTree", label: "parentSpanId" });
      requireTemporalCol(frame, timeCol, "genai.agentTraceTree", "time");
      requireCol(frame, durationCol, { numeric: true, caller: "genai.agentTraceTree", label: "duration" });
      requireCol(frame, opCol, { caller: "genai.agentTraceTree", label: "operation" });
      const inTokCol = optionalCol(frame, explicitInTok, "input_tokens", {
        numeric: true,
        caller: "genai.agentTraceTree",
        label: "inputTokens",
      });
      const outTokCol = optionalCol(frame, explicitOutTok, "output_tokens", {
        numeric: true,
        caller: "genai.agentTraceTree",
        label: "outputTokens",
      });
      const statusCol = optionalCol(frame, explicitStatus, "StatusCode", {
        caller: "genai.agentTraceTree",
        label: "status",
      });
      if (explicitDepth !== undefined) {
        requireCol(frame, explicitDepth, { numeric: true, caller: "genai.agentTraceTree", label: "depth" });
      }

      const durTmp = "__genai_tree_dur";
      const tokTmp = "__genai_tree_tok";
      const isNonRootTmp = "__genai_non_root";
      const depthTmp = "__genai_depth";
      const pNorm = "__genai_p0";
      const sSpanNorm = "__genai_s0";

      const base = (frame as Frame<S>).untyped().assign((r) => {
        const p = r[parentCol]!;
        const pClean = p.cast(t.String).fillNull("").str.replace("\0", "");
        const pStr = when([[pClean.eq("0000000000000000"), lit("", t.String)]], pClean);
        const sStr = r[spanIdCol]!.cast(t.String).fillNull("").str.replace("\0", "");
        const inT = inTokCol ? r[inTokCol]!.fillNull(0).cast(t.Float64) : lit(0, t.Float64);
        const outT = outTokCol ? r[outTokCol]!.fillNull(0).cast(t.Float64) : lit(0, t.Float64);
        return {
          [durTmp]: scaledMsExpr(r[durationCol]!, durationUnit, "ns", "genai.agentTraceTree"),
          [tokTmp]: inT.add(outT),
          [pNorm]: pStr,
          [sSpanNorm]: sStr,
          [isNonRootTmp]: when([[pStr.eq(""), lit(0, t.UInt8)]], lit(1, t.UInt8)),
        };
      });

      let withDepth: Frame<DynamicSchema>;
      if (explicitDepth !== undefined) {
        withDepth = base.assign((r) => ({ [depthTmp]: r[explicitDepth]!.cast(t.Int64) }));
      } else {
        // Compute exact parent-chain depth (0 for root, up to 4+ hops) via uniquely keyed span->parent lookup.
        const parentMap = (outName: string, keyName: string) =>
          base
            .groupBy([traceIdCol, sSpanNorm])
            .agg((r) => ({ [outName]: r[pNorm]!.min() }))
            .rename({ [sSpanNorm]: keyName });

        const hop1 = parentMap("__genai_p1", "__genai_k1");
        const hop2 = parentMap("__genai_p2", "__genai_k2");
        const hop3 = parentMap("__genai_p3", "__genai_k3");

        withDepth = base
          .assign((r) => ({ __genai_k1: r[pNorm]! }))
          .join(hop1, { on: [traceIdCol, "__genai_k1"], how: "left" })
          .assign((r) => ({ __genai_k2: r["__genai_p1"]!.fillNull("") }))
          .join(hop2, { on: [traceIdCol, "__genai_k2"], how: "left" })
          .assign((r) => ({ __genai_k3: r["__genai_p2"]!.fillNull("") }))
          .join(hop3, { on: [traceIdCol, "__genai_k3"], how: "left" })
          .assign((r) => {
            const p0 = r[pNorm]!;
            const p1 = r["__genai_p1"]!.fillNull("");
            const p2 = r["__genai_p2"]!.fillNull("");
            const p3 = r["__genai_p3"]!.fillNull("");
            return {
              [depthTmp]: when(
                [
                  [p0.eq(""), lit(0, t.Int64)],
                  [p1.eq(""), lit(1, t.Int64)],
                  [p2.eq(""), lit(2, t.Int64)],
                  [p3.eq(""), lit(3, t.Int64)],
                ],
                lit(4, t.Int64),
              ),
            };
          });
      }

      const aggregated = withDepth.groupBy([traceIdCol]).agg((r) => {
        const opLower = r[opCol]!.cast(t.String).str.lower();
        const isLlm = opLower.isIn(llmOps);
        const isTool = opLower.isIn(toolOps);
        const errs = statusCol
          ? count().where(errorPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errorCodes))
          : count().where(lit(false, t.Bool));
        return {
          span_count: count(),
          llm_calls: count().where(isLlm),
          tool_calls: count().where(isTool),
          max_depth: r[depthTmp]!.cast(t.Int64).max(),
          root_operation: r[opCol]!.cast(t.String).argMin([r[isNonRootTmp]!, r[timeCol]!, r[spanIdCol]!] as never),
          total_tokens: r[tokTmp]!.cast(t.Float64).sum(),
          total_duration_ms: r[durTmp]!.cast(t.Float64).sum(),
          has_error: errs.gt(0),
          first_ts: r[timeCol]!.min(),
          last_ts: r[timeCol]!.max(),
        };
      });

      return sortBySpecs(
        withOptionalRoles(aggregated, {
          measures: Object.freeze([
            Object.freeze(["span_count", additiveRole()] as const),
            Object.freeze(["llm_calls", additiveRole()] as const),
            Object.freeze(["tool_calls", additiveRole()] as const),
            Object.freeze(["max_depth", nonAdditiveRole("Maximum trace depth cannot be summed across traces.")] as const),
            Object.freeze(["total_tokens", additiveRole({ unit: "tokens" })] as const),
            Object.freeze(["total_duration_ms", nonAdditiveRole("Trace cumulative span duration is not wall-clock additive across traces.", "ms")] as const),
          ]),
        }),
        [asc(traceIdCol)],
      );
    }) as unknown as FrameFn<S, AgentTraceTreeSchema<S, TraceId>>;
  },
);

// ---------------------------------------------------------------------------
// 8. RAG Retrieval & Multi-Turn Conversation Analytics (ADR 0240)
// ---------------------------------------------------------------------------

/**
 * Summarize RAG retrieval latency, chunk counts, context token utilization, top-k similarity scores,
 * and optional hit rates grouped by `by` and optional `every` time buckets.
 */
export const retrievalMetrics: {
  <
    F extends FrameLike,
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const By extends string | readonly string[] | undefined = undefined,
    const Every extends FixedDurationInput | undefined = undefined,
  >(
    frame: F,
    opts?: RetrievalMetricsOptions<Quantiles, By, Every>,
  ): SameFrame<F, RetrievalMetricsSchema<SchemaOfFrame<F>, Quantiles, By, Every>>;
  <
    S extends Schema = DynamicSchema,
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const By extends string | readonly string[] | undefined = undefined,
    const Every extends FixedDurationInput | undefined = undefined,
  >(
    opts?: RetrievalMetricsOptions<Quantiles, By, Every>,
  ): FrameFn<S, RetrievalMetricsSchema<S, Quantiles, By, Every>>;
} = /* @__PURE__ */ dualFrame(
  "genai.retrievalMetrics",
  "by every on time tz latencyMs chunks contextTokens maxContextTokens topScore hit quantiles",
  <
    S extends Schema = DynamicSchema,
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const By extends string | readonly string[] | undefined = undefined,
    const Every extends FixedDurationInput | undefined = undefined,
  >(
    opts: RetrievalMetricsOptions<Quantiles, By, Every> = {},
  ): FrameFn<S, RetrievalMetricsSchema<S, Quantiles, By, Every>> => {
    const byCols = dedupe(strListOf(opts.by, "genai.retrievalMetrics", "by"));
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "genai.retrievalMetrics", "time");
    const tz = requireTz(opts.tz, "genai.retrievalMetrics");
    const dur = opts.every !== undefined ? fixedDuration(opts.every) : undefined;
    if (dur !== undefined && BigInt(dur.ns) <= 0n) {
      fail("E-TYPE", `genai.retrievalMetrics({ every }) must be a positive duration, got ${JSON.stringify(opts.every)}.`);
    }
    const latencyCol = ident(opts.latencyMs ?? "retrieval_latency_ms");
    const chunksCol = ident(opts.chunks ?? "chunks_retrieved");
    const ctxTokCol = ident(opts.contextTokens ?? "context_tokens");
    const quantiles = resolveQuantileSpecs(opts.quantiles, [0.5, 0.95, 0.99], "genai.retrievalMetrics", "_latency_ms");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "genai.retrievalMetrics");
      for (const c of byCols) requireCol(frame, c, { caller: "genai.retrievalMetrics", label: "by" });
      requireCol(frame, latencyCol, { numeric: true, caller: "genai.retrievalMetrics", label: "latencyMs" });
      requireCol(frame, chunksCol, { numeric: true, caller: "genai.retrievalMetrics", label: "chunks" });
      requireCol(frame, ctxTokCol, { numeric: true, caller: "genai.retrievalMetrics", label: "contextTokens" });
      const maxCtxCol = optionalCol(frame, opts.maxContextTokens, "max_context_tokens", { caller: "genai.retrievalMetrics", label: "maxContextTokens", numeric: true });
      const topScoreCol = optionalCol(frame, opts.topScore, "top_score", { caller: "genai.retrievalMetrics", label: "topScore", numeric: true });
      const hitCol = optionalCol(frame, opts.hit, "hit", { caller: "genai.retrievalMetrics", label: "hit" });

      let staged = (frame as Frame<S>).untyped();
      const groupKeys = [...byCols];
      if (opts.every !== undefined && dur !== undefined) {
        const durNs = BigInt(dur.ns);
        const timeCol = resolveTimeCol(staged, explicitTime, "Timestamp");
        const timeRt = requireTemporalCol(staged, timeCol, "genai.retrievalMetrics", "time");
        if (timeRt?.kind === "date" && durNs < DAY_NS) {
          fail("E-TYPE", `genai.retrievalMetrics({ every: ${JSON.stringify(opts.every)} }) cannot bucket a Date column at sub-day granularity.`);
        }
        staged = staged.assign((r) => ({ bucket: floorExpr(r[timeCol]!, opts.every!, durNs, timeRt, tz) }));
        groupKeys.unshift("bucket");
      }

      const aggSpec = (r: C.RowOf<DynamicSchema>) => {
        const lat = r[latencyCol]!.cast(t.Float64);
        const chunks = r[chunksCol]!.cast(t.Float64);
        const ctxTok = r[ctxTokCol]!.cast(t.Float64);
        const rec: Record<string, C.AggValue> = {
          retrieval_count: count(),
          total_chunks: chunks.sum(),
          avg_chunks: chunks.mean(),
          avg_context_tokens: ctxTok.mean(),
        };
        for (const qc of quantiles) {
          rec[qc.label] = lat.quantile(qc.q);
        }
        if (maxCtxCol !== undefined) {
          const maxCtx = r[maxCtxCol]!.cast(t.Float64);
          rec["avg_context_utilization"] = when([[maxCtx.gt(0), ctxTok.div(maxCtx)]], lit(null, t.Nullable(t.Float64))).mean();
        }
        if (topScoreCol !== undefined) {
          const sc = r[topScoreCol]!.cast(t.Float64);
          rec["avg_top_score"] = sc.mean();
          rec["p50_top_score"] = sc.quantile(0.5);
        }
        if (hitCol !== undefined) {
          const hitExpr = r[hitCol]!;
          const hitRt = frameColsOf(staged).find((c) => c.name === hitCol)?.rt;
          const isHit = hitRt?.kind === "bool" ? hitExpr : hitExpr.cast(t.Float64).gt(0);
          rec["hit_rate"] = when(
            [
              [hitExpr.isNull(), lit(null, t.Nullable(t.Float64))],
              [isHit, lit(1, t.Float64)],
            ],
            lit(0, t.Float64),
          ).mean();
        }
        return rec;
      };

      const grouped = groupKeys.length ? staged.groupBy(groupKeys).agg(aggSpec) : staged.agg(aggSpec);
      const measures: (readonly [string, Measure])[] = [
        Object.freeze(["retrieval_count", additiveRole()] as const),
        Object.freeze(["total_chunks", additiveRole()] as const),
        Object.freeze(["avg_chunks", nonAdditiveRole("Average chunk count cannot be re-averaged across groups.")] as const),
        Object.freeze(["avg_context_tokens", nonAdditiveRole("Average context tokens cannot be re-averaged across groups.", "tokens")] as const),
        ...quantiles.map((qc) =>
          Object.freeze([qc.label, nonAdditiveRole(`Retrieval latency quantile ${qc.label} cannot be re-averaged.`, "ms")] as const),
        ),
        ...(maxCtxCol !== undefined ? [Object.freeze(["avg_context_utilization", nonAdditiveRole("Context utilization ratio cannot be re-averaged.")] as const)] : []),
        ...(topScoreCol !== undefined
          ? [
              Object.freeze(["avg_top_score", nonAdditiveRole("Average similarity score cannot be re-averaged.")] as const),
              Object.freeze(["p50_top_score", nonAdditiveRole("Similarity score quantile cannot be re-averaged.")] as const),
            ]
          : []),
        ...(hitCol !== undefined ? [Object.freeze(["hit_rate", nonAdditiveRole("Retrieval hit rate cannot be re-averaged.")] as const)] : []),
      ];
      const roled = withOptionalRoles(grouped, { measures: Object.freeze(measures) });
      return (groupKeys.length ? sortBySpecs(roled, groupKeys.map((c) => asc(c))) : roled) as unknown as Frame<RetrievalMetricsSchema<S, Quantiles, By, Every>>;
    }) as unknown as FrameFn<S, RetrievalMetricsSchema<S, Quantiles, By, Every>>;
  },
);

/**
 * Summarize multi-turn LLM conversations/threads by `sessionId` (and optional `by`):
 * turn count, duration, multi-turn token growth (`first_turn_tokens`, `last_turn_tokens`, `token_growth`, `token_growth_ratio`),
 * total cost, single-turn drop-off indicator, and optional error exit flag.
 */
export const conversationSummary: {
  <
    F extends FrameLike,
    const SessionId extends string = "session_id",
    const By extends string | readonly string[] | undefined = undefined,
  >(
    frame: F,
    opts?: ConversationSummaryOptions<SessionId, By>,
  ): SameFrame<F, ConversationSummarySchema<SchemaOfFrame<F>, SessionId, By>>;
  <
    S extends Schema = DynamicSchema,
    const SessionId extends string = "session_id",
    const By extends string | readonly string[] | undefined = undefined,
  >(
    opts?: ConversationSummaryOptions<SessionId, By>,
  ): FrameFn<S, ConversationSummarySchema<S, SessionId, By>>;
} = /* @__PURE__ */ dualFrame(
  "genai.conversationSummary",
  "sessionId by on time inputTokens outputTokens totalTokens cost status errorCode",
  <
    S extends Schema = DynamicSchema,
    const SessionId extends string = "session_id",
    const By extends string | readonly string[] | undefined = undefined,
  >(
    opts: ConversationSummaryOptions<SessionId, By> = {},
  ): FrameFn<S, ConversationSummarySchema<S, SessionId, By>> => {
    const sessionCol = ident(opts.sessionId ?? "session_id");
    const byCols = dedupe([...strListOf(opts.by, "genai.conversationSummary", "by"), sessionCol]);
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "genai.conversationSummary", "time");
    const errCodes = opts.errorCode === undefined
      ? (["ERROR", "STATUS_CODE_ERROR", "Error"] as const)
      : requireErrorCode(opts.errorCode, "genai.conversationSummary");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "genai.conversationSummary");
      for (const c of byCols) requireCol(frame, c, { caller: "genai.conversationSummary", label: "sessionId/by" });
      const timeCol = resolveTimeCol(frame, explicitTime, "timestamp");
      const timeRt = requireTemporalCol(frame, timeCol, "genai.conversationSummary", "time");
      const inCol = optionalCol(frame, opts.inputTokens, "input_tokens", { caller: "genai.conversationSummary", label: "inputTokens", numeric: true });
      const outCol = optionalCol(frame, opts.outputTokens, "output_tokens", { caller: "genai.conversationSummary", label: "outputTokens", numeric: true });
      const totCol = optionalCol(frame, opts.totalTokens, "total_tokens", { caller: "genai.conversationSummary", label: "totalTokens", numeric: true });
      const costCol = optionalCol(frame, opts.cost, "cost_usd", { caller: "genai.conversationSummary", label: "cost", numeric: true });
      const statusCol = optionalCol(frame, opts.status, "status", { caller: "genai.conversationSummary", label: "status" });

      const hasTokens = totCol !== undefined || inCol !== undefined || outCol !== undefined;
      const tokTmp = "__genai_cs_tok";
      const nullF64 = lit(null, t.Nullable(t.Float64));

      let staged = (frame as Frame<S>).untyped();
      if (hasTokens) {
        staged = staged.assign((r) => {
          const val = totCol !== undefined
            ? r[totCol]!.cast(t.Float64)
            : (inCol !== undefined ? r[inCol]!.cast(t.Float64).fillNull(0) : lit(0, t.Float64))
                .add(outCol !== undefined ? r[outCol]!.cast(t.Float64).fillNull(0) : lit(0, t.Float64));
          return { [tokTmp]: val };
        });
      }

      const argOrderCols = resolveOrderSpec(frame, timeCol);
      const grouped = staged.groupBy(byCols).agg((r) => {
        const ts = r[timeCol]!;
        const argKey = argOrderCols.length > 1 ? argOrderCols.map((c) => r[c]!) : r[argOrderCols[0]!]!;
        const rec: Record<string, C.AggValue> = {
          turn_count: count(),
          first_ts: ts.min(),
          last_ts: ts.max(),
        };
        if (hasTokens) {
          const tok = r[tokTmp]!.cast(t.Float64);
          rec["total_tokens"] = tok.sum();
          rec["first_turn_tokens"] = tok.argMin(argKey as never);
          rec["last_turn_tokens"] = tok.argMax(argKey as never);
        }
        if (costCol !== undefined) {
          rec["total_cost"] = r[costCol]!.cast(t.Float64).sum();
        }
        if (statusCol !== undefined) {
          const isErrFlag = when(
            [[errorPred(r as unknown as Readonly<Record<string, unknown>>, statusCol, errCodes).fillNull(false), lit(1, t.UInt8)]],
            lit(0, t.UInt8),
          );
          rec["__genai_cs_errs"] = isErrFlag.argMax(argKey as never);
        }
        return rec;
      });

      const dropNames: string[] = [];
      if (statusCol !== undefined) dropNames.push("__genai_cs_errs");

      const derived = grouped.assign((r) => {
        const isDate = timeRt?.kind === "date";
        const firstT = r["first_ts"]!;
        const lastT = r["last_ts"]!;
        const durationS = isDate
          ? (lastT as unknown as { dt: { diff(o: unknown, u: string): Expr<TFloat, boolean> } }).dt.diff(firstT, "d").cast(t.Float64).mul(86400)
          : (lastT as unknown as { dt: { diff(o: unknown, u: string): Expr<TFloat, boolean> } }).dt.diff(firstT, "ms").cast(t.Float64).div(1000);
        const rec: Record<string, C.RowValue> = {
          duration_s: durationS,
          is_single_turn: r["turn_count"]!.eq(1),
        };
        if (hasTokens) {
          const ft = r["first_turn_tokens"]!.cast(t.Float64);
          const lt = r["last_turn_tokens"]!.cast(t.Float64);
          rec["token_growth"] = lt.sub(ft);
          rec["token_growth_ratio"] = when([[ft.notNull().and(ft.gt(0)), lt.div(ft)]], nullF64);
        }
        if (statusCol !== undefined) {
          rec["ended_with_error"] = r["__genai_cs_errs"]!.gt(0).fillNull(false);
        }
        return rec;
      });

      const finalFrame = dropNames.length ? derived.drop(...dropNames) : derived;
      const measures: (readonly [string, Measure])[] = [
        Object.freeze(["turn_count", additiveRole()] as const),
        Object.freeze(["duration_s", nonAdditiveRole("Conversation wall-clock duration cannot be summed blindly across overlapping threads.", "s")] as const),
        ...(hasTokens
          ? [
              Object.freeze(["total_tokens", additiveRole({ unit: "tokens" })] as const),
              Object.freeze(["first_turn_tokens", nonAdditiveRole("Snapshot turn token count is non-additive.", "tokens")] as const),
              Object.freeze(["last_turn_tokens", nonAdditiveRole("Snapshot turn token count is non-additive.", "tokens")] as const),
              Object.freeze(["token_growth", nonAdditiveRole("Per-thread token delta is non-additive across unequal lengths.", "tokens")] as const),
              Object.freeze(["token_growth_ratio", nonAdditiveRole("Per-thread token growth ratio cannot be summed or re-averaged.")] as const),
            ]
          : []),
        ...(costCol !== undefined ? [Object.freeze(["total_cost", additiveRole()] as const)] : []),
      ];
      return sortBySpecs(withOptionalRoles(finalFrame, { measures: Object.freeze(measures) }), byCols.map((c) => asc(c))) as unknown as Frame<ConversationSummarySchema<S, SessionId, By>>;
    }) as unknown as FrameFn<S, ConversationSummarySchema<S, SessionId, By>>;
  },
);

/** OpenTelemetry GenAI / LLM telemetry analytics pack (`@chdf/chdf/packs/genai`). */
export const genai: GenAiNamespace = /* @__PURE__ */ Object.freeze({
  genaiRoles,
  withGenAiAttrs,
  tokenUsage,
  costAttribution,
  latencyMetrics,
  evalSummary,
  agentTraceTree,
  retrievalMetrics,
  conversationSummary,
});
