// Product, web & event analytics pack (`@chdf/chdf/packs/analytics`, §3.2, §5.6; #422, decision 0138, decision 0223).
//
// Pure functions expanding eagerly to core chdf Expr, Agg, Roles, and Frame nodes:
// - Event schema role preset (`eventRoles`)
// - Multi-step conversion funnels (`funnel` via core `windowFunnel`)
// - N-period cohort retention matrices (`retention`)
// - Causal inactivity-gap sessionization & session rollups (`sessionize`, `checkCausal().ok === true`)
// - Daily/weekly/monthly active-user stickiness (`dauMau`: `dau`, `wau`, `mau`, `dau_wau_ratio`, `dau_mau_ratio`)
// - Causal multi-touch marketing attribution (`attribution`: `last_touch` via `asofJoin`, `first_touch`, `time_decay`)
// - Two-sample proportion & continuous Welch A/B test statistics (`abTest` using core `sqrt()` + `erfc()`)
//
// Zero runtime dependencies, zero prototype patching, zero custom IR nodes, and zero `fn.*` escape hatches.
// Every rate, ratio, lift, standard error, z-score, p-value, and confidence bound is tagged via `withRoles()`
// (`ratio` or `nonAdditive`) so `rollup()` never silently averages conversion rates or test statistics.

import type * as C from "../../spec/contracts.ts";
import type {
  AnyFrame,
  AsSchema,
  BoolValue,
  ColType,
  CountCol,
  Dimension,
  DurationInput,
  DynamicSchema,
  Expr,
  FixedDurationInput,
  Frame,
  FrameFn,
  LocalFrame,
  Measure,
  RowOf,
  Schema,
  ScopedRoles,
  Simplify,
  TBool,
  TDate,
  TFloat,
  TInt,
  TStr,
  TTime,
  TypeSpecs,
} from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { fail } from "../errors.ts";
import { ascSpec, count as countImpl, descSpec, literal, ranking, when as whenImpl, windowFunnel as windowFunnelImpl, zoneOf } from "../expr.ts";
import { given, takes } from "../takes.ts";
import { t as tImpl, type RType } from "../types.ts";
import { duration, fixedDuration } from "../value.ts";
import { dualFrame, isFrameLike, requireCol, requireFrame } from "./_cols.ts";
import {
  DAY_NS,
  INV_SQRT_2,
  dedupeCols as dedupe,
  floorExpr,
  isPlainRecord,
  requireBool,
  requireTemporalCol,
  requireTz,
  resolveSingleEntityCol,
  resolveTimeAlias,
  resolveTimeCol,
  retractNonAdditiveMeasure,
  safeRoles,
  sortBySpecs,
  strListOf,
  withOptionalRoles,
} from "./_shared.ts";
import type {
  EntityKeysOfFrame,
  FrameLike,
  KeysOf,
  MatchingFrame,
  PackAggSchema,
  PackAssign,
  SameFrame,
  SchemaOfFrame,
} from "./_types.ts";

const t = tImpl as unknown as TypeSpecs;
const count = countImpl as unknown as typeof C.count;
const lit = literal as unknown as typeof C.lit;
const when = whenImpl as unknown as typeof C.when;
const asc = ascSpec as unknown as typeof C.asc;
const desc = descSpec as unknown as typeof C.desc;
const rowNumber = ((options?: unknown) => ranking("rowNumber", options)) as unknown as typeof C.rowNumber;
const windowFunnel = windowFunnelImpl as unknown as typeof C.windowFunnel;

const WEEK_NS = 604_800_000_000_000n;
const MAX_FUNNEL_STEPS = 32;
const MAX_RETENTION_PERIODS = 60;

// ---------------------------------------------------------------------------
// Public Types & Options Interfaces
// ---------------------------------------------------------------------------

export type FunnelMode = "default" | "strict_deduplication" | "strict_order" | "strict_increase";

/** Custom row predicate evaluated per event row in `funnel()` or `retention()`. */
export type EventPredicate = (r: RowOf<DynamicSchema>) => BoolValue;

/** Named step definition for `funnel()` with explicit output column prefix `name`. */
export interface NamedFunnelStep {
  /** Output column prefix for this step (e.g. `"signup"` -> `signup_users`, `signup_rate`, `signup_conv`, `signup_dropoff`). */
  readonly name: string;
  /** Event name string (matched against `event` column) or custom row predicate `(r) => BoolValue`. */
  readonly match: string | EventPredicate;
}

/** Funnel step: an event name string, a custom row predicate `(r) => BoolValue`, or `{ name, match }`. */
export type FunnelStep = string | EventPredicate | NamedFunnelStep;

export interface EventRolesOptions {
  /** Event timestamp column name (alias `on`; default `"timestamp"`). Sets `eventTime`. */
  readonly time?: string;
  /** Alias for `time`: event timestamp column name (default `"timestamp"`). Sets `eventTime`. */
  readonly on?: string;
  /** User / actor entity key column(s) (default `"user_id"`). Sets `entityKeys`. */
  readonly entity?: string | readonly string[];
  /** Optional tie-break sequence column (e.g. `"event_id"` or `"seq"`). Sets `tieBreakSeq`. */
  readonly tieBreakSeq?: string;
  /** Declare that `(entity, time)` uniquely orders events (default `false`). */
  readonly uniqueOrder?: boolean;
  /** Optional event name column tagged as a `dimension`. */
  readonly event?: string;
  /** Optional marketing channel column tagged as a `dimension`. */
  readonly channel?: string;
  /** Optional experiment variant column tagged as a `dimension`. */
  readonly variant?: string;
  /** Additional dimension column(s) tagged as `dimensions`. */
  readonly dimensions?: string | readonly string[];
  /** Single additive numeric measure column (e.g. `"revenue"`). */
  readonly measure?: string;
  /** Additional additive numeric measure column(s) (e.g. `["revenue", "quantity"]`). */
  readonly measures?: string | readonly string[];
  /** Non-additive numeric column(s) (e.g. rates, scores, indices). */
  readonly nonAdditive?: string | readonly string[];
  /** Fixed currency code applied to declared additive measures (L12). */
  readonly currency?: string;
  /** Currency column name applied to declared additive measures (L12). */
  readonly currencyColumn?: string;
  /** Optional unit label attached to declared additive measures. */
  readonly unit?: string;
}

export interface FunnelOptions<
  Steps extends readonly FunnelStep[] = readonly FunnelStep[],
  By extends string | readonly string[] | undefined = undefined,
> {
  /** Ordered conversion steps (2..32): event name strings, custom predicates `(r) => BoolValue`, or `{ name, match }`. */
  readonly steps: Steps;
  /** Maximum elapsed time window from step 1 through the final step (e.g. `"1h"`, `"24h"`, `"7d"`). */
  readonly window: FixedDurationInput;
  /** Entity / user key column name (default `"user_id"`). */
  readonly entity?: string;
  /** Event timestamp column name (alias `on`; default annotated `eventTime` or `"timestamp"`). */
  readonly time?: string;
  /** Alias for `time`: event timestamp column name (default annotated `eventTime` or `"timestamp"`). */
  readonly on?: string;
  /** Event name column matched by string steps (default `"event"`). */
  readonly event?: string;
  /** Optional grouping dimension(s) (e.g. `"channel"` or `["channel", "country"]`). */
  readonly by?: By;
  /** ClickHouse `windowFunnel` matching mode (default `"default"`). */
  readonly mode?: FunnelMode;
}

export type WeekStart = "monday" | "sunday" | "epoch";

export interface RetentionOptions<
  Periods extends number = number,
  By extends string | readonly string[] | undefined = undefined,
  Time extends string | undefined = undefined,
> {
  /** Number of post-cohort periods to compute (`1..60`), emitting `p0..pN` and `r0..rN`. */
  readonly periods: Periods;
  /** Cohort & retention bucket width (default `"1d"`, e.g. `"1d"`, `"1w"`, `"7d"`, `"1mo"`, `"1q"`, `"1y"`, `"1h"`). */
  readonly every?: DurationInput;
  /** First day of week for `"1w"` / week-multiple buckets (default `"monday"`; pass `"epoch"` for ClickHouse's Thursday epoch alignment). */
  readonly weekStart?: WeekStart;
  /** Optional time zone for day-or-wider timestamp bucketing (defaults to the column's zone or `"UTC"`). */
  readonly tz?: string;
  /** Entity / user key column name (default annotated `entityKeys` or `"user_id"`). */
  readonly entity?: string;
  /** Event timestamp column name (alias `on`; default annotated `eventTime` or `"timestamp"`). */
  readonly time?: Time;
  /** Alias for `time`: event timestamp column name (default annotated `eventTime` or `"timestamp"`). */
  readonly on?: Time;
  /** Event name column used when `startEvent` or `returnEvent` is a string (default `"event"`). */
  readonly event?: string;
  /** Qualifying cohort-entry event name or predicate (default: every event). */
  readonly startEvent?: string | EventPredicate;
  /** Qualifying return-activity event name or predicate (default: every event). */
  readonly returnEvent?: string | EventPredicate;
  /** Optional grouping dimension(s) alongside `cohort` (e.g. `"channel"` or `["country", "plan"]`). */
  readonly by?: By;
}

type SessionizeEntityKeys<
  S extends Schema,
  Entity extends string | undefined,
  EK extends string,
> = [Entity] extends [string]
  ? Entity
  : [Entity] extends [undefined]
    ? [keyof S & EK] extends [never]
      ? "user_id" extends keyof S
        ? "user_id"
        : string
      : keyof S & EK
    : string;

export type SessionizeSchema<
  S extends Schema,
  SessionNumCol extends string = "session_num",
  SessionIdCol extends string = "session_id",
  Summarize extends boolean = false,
  Entity extends string | undefined = undefined,
  By extends string | readonly string[] | undefined = undefined,
  Time extends string | undefined = undefined,
  EK extends string = never,
> = [Summarize] extends [true]
  ? string extends SessionNumCol
    ? DynamicSchema
    : string extends SessionIdCol
      ? DynamicSchema
      : PackAggSchema<
          S,
          SessionizeEntityKeys<S, Entity, EK> | KeysOf<By>,
          {
            readonly [K in SessionNumCol | SessionIdCol]: K extends SessionNumCol
              ? ColType<TInt<64, false>, false>
              : ColType<TStr, false>;
          } & {
            readonly session_start: RetentionCohortCol<S, Time>;
            readonly session_end: RetentionCohortCol<S, Time>;
            readonly event_count: CountCol;
            readonly duration_s: ColType<TFloat, true>;
          },
          ColType<TStr, false>
        >
  : [Summarize] extends [false]
    ? string extends SessionNumCol
      ? DynamicSchema
      : string extends SessionIdCol
        ? DynamicSchema
        : PackAssign<
            S,
            {
              readonly [K in SessionNumCol | SessionIdCol]: K extends SessionNumCol
                ? ColType<TInt<64, false>, false>
                : ColType<TStr, false>;
            }
          >
    : DynamicSchema;

export interface SessionizeOptions<
  SessionNumCol extends string = "session_num",
  SessionIdCol extends string = "session_id",
  Summarize extends boolean = false,
  Entity extends string | undefined = string | undefined,
  By extends string | readonly string[] | undefined = string | readonly string[] | undefined,
  Time extends string | undefined = string | undefined,
> {
  /** Inactivity gap threshold starting a new session when `(ts - prev_ts) > gap` (default `"30m"`). */
  readonly gap?: FixedDurationInput;
  /** Entity / user key column name (default `"user_id"`). */
  readonly entity?: Entity;
  /** Event timestamp column name (alias `on`; default annotated `eventTime` or `"timestamp"`). */
  readonly time?: Time;
  /** Alias for `time`: event timestamp column name (default annotated `eventTime` or `"timestamp"`). */
  readonly on?: Time;
  /** Output deterministic session identifier column name (default `"session_id"`). */
  readonly sessionIdCol?: SessionIdCol;
  /** Output causal 1-based per-entity session number column name (default `"session_num"`). */
  readonly sessionNumCol?: SessionNumCol;
  /** When `true`, aggregates rows into per-session `session_start`, `session_end`, `duration_s`, and `event_count` (default `false`). */
  readonly summarize?: Summarize;
  /** Optional additional partition key(s) alongside `entity` (e.g. `"tenant_id"`). */
  readonly by?: By;
  /** Optional tie-break column(s) ordering same-timestamp events within each partition. */
  readonly tieBreak?: string | readonly string[];
}

export interface DauMauOptions<
  By extends string | readonly string[] | undefined = undefined,
  Time extends string | undefined = undefined,
> {
  /** Entity / user key column name (default `"user_id"`). */
  readonly entity?: string;
  /** Event timestamp column name (alias `on`; default annotated `eventTime` or `"timestamp"`). */
  readonly time?: Time;
  /** Alias for `time`: event timestamp column name (default annotated `eventTime` or `"timestamp"`). */
  readonly on?: Time;
  /** Optional grouping dimension(s) alongside `day` (e.g. `"platform"` or `["country", "platform"]`). */
  readonly by?: By;
  /** Use ClickHouse approximate HyperLogLog distinct counts (`uniq`) instead of exact (`uniqExact`) (default `false`). */
  readonly approx?: boolean;
  /** Optional time zone for daily timestamp bucketing (defaults to the column's zone or `"UTC"`). */
  readonly tz?: string;
}

export type AttributionModel = "last_touch" | "first_touch" | "time_decay";

export interface AttributionOptions<
  Channel extends string = "channel",
  By extends string | readonly string[] | undefined = undefined,
> {
  /** Attribution model: `"last_touch"` (default, causal `asofJoin`), `"first_touch"`, or `"time_decay"`. */
  readonly model?: AttributionModel;
  /** Maximum lookback attribution window before conversion (default `"30d"`). */
  readonly window?: FixedDurationInput;
  /** Exponential decay half-life for `model: "time_decay"` (default `"7d"`). */
  readonly halfLife?: FixedDurationInput;
  /** Entity / user key column shared by `touches` and `conversions` (default `"user_id"`). */
  readonly entity?: string;
  /** Touchpoint timestamp column on `touches` (default `"timestamp"`). */
  readonly touchTime?: string;
  /** Conversion timestamp column on `conversions` (default `"timestamp"`). */
  readonly convTime?: string;
  /** Marketing channel column on `touches` (default `"channel"`). */
  readonly channel?: Channel;
  /** Optional numeric conversion value / revenue column on `conversions` (defaults to unit value `1.0` per conversion). */
  readonly value?: string;
  /** Optional grouping dimension(s) on `conversions` alongside `channel`. */
  readonly by?: By;
}

export interface AbTestOptions<
  Variant extends string = "variant",
  By extends string | readonly string[] | undefined = undefined,
  Metric extends string | undefined = undefined,
> {
  /** Experiment variant / arm column name (default `"variant"`). */
  readonly variant?: Variant;
  /** Control arm label inside `variant` (default `"control"`). */
  readonly control?: string;
  /** Conversion indicator column (Bool or 0/1 numeric) for a two-sample proportion z-test (default `"converted"` when `metric` is omitted). */
  readonly converted?: string;
  /** Continuous numeric outcome column for a two-sample Welch t-test (mutually exclusive with `converted`). */
  readonly metric?: Metric;
  /** Optional stratification dimension(s) (each stratum compares its variants against its own `control` arm). */
  readonly by?: By;
  /** Two-sided significance level strictly in `(0, 1)` (default `0.05`). */
  readonly alpha?: number;
}

type FunnelStepPrefix<Item, Idx extends number> =
  Item extends { readonly name: infer N extends string }
    ? string extends N ? string : N
    : Idx extends 0 ? "step_1" : Idx extends 1 ? "step_2" : Idx extends 2 ? "step_3" :
      Idx extends 3 ? "step_4" : Idx extends 4 ? "step_5" : Idx extends 5 ? "step_6" :
      Idx extends 6 ? "step_7" : Idx extends 7 ? "step_8" : Idx extends 8 ? "step_9" :
      Idx extends 9 ? "step_10" : Idx extends 10 ? "step_11" : Idx extends 11 ? "step_12" :
      string;

type FunnelStepFields<P extends string, Idx extends number> =
  string extends P
    ? { readonly [k: string]: ColType<TFloat, false> }
    : Idx extends 0
      ? { readonly [K in `${P}_users`]: CountCol } & { readonly [K in `${P}_rate`]: ColType<TFloat, false> }
      : { readonly [K in `${P}_users`]: CountCol } & {
          readonly [K in `${P}_rate` | `${P}_conv` | `${P}_dropoff`]: ColType<TFloat, false>;
        };

type FunnelStepsCols<Steps extends readonly FunnelStep[], Acc extends readonly 1[] = []> =
  number extends Steps["length"]
    ? { readonly [k: string]: ColType<TFloat, false> }
    : Steps extends readonly [infer Head, ...infer Tail extends readonly FunnelStep[]]
      ? Acc["length"] extends 12
        ? { readonly [k: string]: ColType<TFloat, false> }
        : FunnelStepFields<FunnelStepPrefix<Head, Acc["length"]>, Acc["length"]> &
            FunnelStepsCols<Tail, readonly [...Acc, 1]>
      : {};

export type FunnelSchema<
  S extends Schema,
  Steps extends readonly FunnelStep[] = readonly FunnelStep[],
  By extends string | readonly string[] | undefined = undefined,
> = PackAggSchema<S, KeysOf<By>, FunnelStepsCols<Steps>>;

type SmallRetentionPeriod =
  | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12
  | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23 | 24;

type RetentionIdxTuple<N extends number, Acc extends readonly 1[] = []> =
  Acc["length"] extends N
    ? Acc["length"]
    : Acc["length"] | RetentionIdxTuple<N, readonly [...Acc, 1]>;

type RetentionIdx<N extends number> = N extends SmallRetentionPeriod ? RetentionIdxTuple<N> : number;

type RetentionCohortCol<S extends Schema, Time extends string | undefined> =
  string extends keyof S
    ? ColType<TTime, true>
    : ([Time] extends [undefined] ? ("timestamp" extends keyof S ? S["timestamp"] : never) : Time extends keyof S ? S[Time] : never) extends ColType<infer B, boolean>
      ? B extends TDate
        ? ColType<TDate, true>
        : ColType<TTime, true>
      : ColType<TTime, true>;

export type RetentionSchema<
  S extends Schema,
  Periods extends number = number,
  By extends string | readonly string[] | undefined = undefined,
  Time extends string | undefined = undefined,
> = number extends RetentionIdx<Periods>
  ? DynamicSchema
  : PackAggSchema<
      S,
      KeysOf<By>,
      {
        readonly cohort: RetentionCohortCol<S, Time>;
        readonly cohort_size: CountCol;
      } & {
        readonly [I in RetentionIdx<Periods> as `p${I}`]: CountCol;
      } & {
        readonly [I in RetentionIdx<Periods> as `r${I}`]: ColType<TFloat, false>;
      }
    >;

type DauMauDayCol<S extends Schema, Time extends string | undefined> =
  string extends keyof S
    ? ColType<TTime, false>
    : ([Time] extends [undefined] ? ("timestamp" extends keyof S ? S["timestamp"] : never) : Time extends keyof S ? S[Time] : never) extends ColType<infer B, infer N>
      ? B extends TDate
        ? ColType<TDate, N>
        : ColType<TTime, N>
      : ColType<TTime, false>;

export type DauMauSchema<
  S extends Schema,
  By extends string | readonly string[] | undefined = undefined,
  Time extends string | undefined = undefined,
> = PackAggSchema<
  S,
  KeysOf<By>,
  {
    readonly day: DauMauDayCol<S, Time>;
    readonly dau: CountCol;
    readonly wau: CountCol;
    readonly mau: CountCol;
    readonly dau_wau_ratio: ColType<TFloat, false>;
    readonly dau_mau_ratio: ColType<TFloat, false>;
  }
>;

export type AttributionSchema<
  TouchesS extends Schema,
  ConversionsS extends Schema,
  Channel extends string = "channel",
  By extends string | readonly string[] | undefined = undefined,
> = string extends Channel
  ? DynamicSchema
  : string extends keyof TouchesS
    ? DynamicSchema
    : string extends keyof ConversionsS
      ? DynamicSchema
      : string extends KeysOf<By>
        ? DynamicSchema
        : AsSchema<
            Simplify<
              {
                readonly [K in KeysOf<By>]: K extends keyof ConversionsS ? ConversionsS[K] : ColType<TStr, false>;
              } & {
                readonly [K in Channel]: K extends keyof TouchesS ? TouchesS[K] : ColType<TStr, false>;
              } & {
                readonly attributed_conversions: ColType<TFloat, false>;
                readonly attributed_value: ColType<TFloat, false>;
                readonly conversion_share: ColType<TFloat, true>;
              }
            >
          >;

export type AbTestSchema<
  S extends Schema,
  Variant extends string = "variant",
  By extends string | readonly string[] | undefined = undefined,
  Metric extends string | undefined = undefined,
> = PackAggSchema<
  S,
  KeysOf<By> | Variant,
  ([Metric] extends [string]
    ? {
        readonly n: CountCol;
        readonly mean: ColType<TFloat, true>;
        readonly variance: ColType<TFloat, true>;
        readonly control_mean: ColType<TFloat, true>;
      }
    : [Metric] extends [undefined]
      ? {
          readonly n: CountCol;
          readonly conversions: CountCol;
          readonly rate: ColType<TFloat, false>;
          readonly control_rate: ColType<TFloat, true>;
        }
      : { readonly [k: string]: ColType<TFloat, true> }) & {
    readonly lift: ColType<TFloat, true>;
    readonly relative_lift: ColType<TFloat, true>;
    readonly se: ColType<TFloat, true>;
    readonly z_score: ColType<TFloat, true>;
    readonly p_value: ColType<TFloat, true>;
    readonly ci_low: ColType<TFloat, true>;
    readonly ci_high: ColType<TFloat, true>;
    readonly significant: ColType<TBool, false>;
  },
  ColType<TStr, false>
>;

export interface UserPathsOptions {
  /** Entity/session identifier column (default non-inferred single `entityKeys` or `"user_id"`). */
  readonly entity?: string;
  /** Timestamp column (alias for `time`). */
  readonly on?: string;
  /** Timestamp column (default `eventTime` role or `"ts"`). */
  readonly time?: string;
  /** Event name column (default `"event"`). */
  readonly event?: string;
  /** Optional tie-breaking column when two events share the exact same timestamp. */
  readonly tieBreak?: string;
  /** Maximum ordered transition steps per entity/session (default `3`, range `2..10`). */
  readonly maxSteps?: number;
  /** Maximum top paths returned (default `20`). */
  readonly topN?: number;
  /** Path step delimiter (default `" -> "`). */
  readonly separator?: string;
  /** Minimum entity count threshold (default `1`). */
  readonly minCount?: number;
}

export interface CohortLtvOptions<
  By extends string | readonly string[] | undefined = undefined,
> {
  /** Entity/user identifier column (default non-inferred single `entityKeys` or `"user_id"`). */
  readonly entity?: string;
  /** Event timestamp column (alias for `time`). */
  readonly on?: string;
  /** Event timestamp column (default `eventTime` role or `"ts"`). */
  readonly time?: string;
  /** Revenue / value metric column (default `"revenue"`). */
  readonly value?: string;
  /** Optional explicit cohort acquisition timestamp column (defaults to `min(time)` per entity). */
  readonly cohortTime?: string;
  /** Cohort age bucket unit: `"day"`, `"week"`, or `"month"` (default `"month"`). */
  readonly unit?: "day" | "week" | "month";
  /** Maximum cohort age bucket emitted inclusively (`0..maxAge`, default `12`, max `120`). */
  readonly maxAge?: number;
  /** Optional extra grouping dimensions alongside `cohort` and `age`. */
  readonly by?: By;
  /** Optional IANA timezone for calendar cohort bucketing. */
  readonly tz?: string;
}

export type UserPathsSchema = AsSchema<{
  readonly path: ColType<TStr, false>;
  readonly entity_count: CountCol;
  readonly share: ColType<TFloat, true>;
}>;

export type CohortLtvSchema<
  S extends Schema = DynamicSchema,
  By extends string | readonly string[] | undefined = undefined,
> = PackAggSchema<
  S,
  KeysOf<By>,
  {
    readonly cohort: ColType<TTime | TDate, false>;
    readonly age: ColType<TFloat, false>;
    readonly cohort_size: ColType<TFloat, true>;
    readonly active_entities: CountCol;
    readonly period_value: ColType<TFloat, true>;
    readonly cumulative_value: ColType<TFloat, true>;
    readonly ltv: ColType<TFloat, true>;
  }
>;

export interface AnalyticsNamespace {
  readonly eventRoles: typeof eventRoles;
  readonly funnel: typeof funnel;
  readonly retention: typeof retention;
  readonly sessionize: typeof sessionize;
  readonly dauMau: typeof dauMau;
  readonly attribution: typeof attribution;
  readonly abTest: typeof abTest;
  readonly userPaths: typeof userPaths;
  readonly cohortLtv: typeof cohortLtv;
}

// ---------------------------------------------------------------------------
// Internal Validation & Pure IR Helpers
// ---------------------------------------------------------------------------

function sortByAsc(frame: Frame<DynamicSchema>, cols: readonly string[]): Frame<DynamicSchema> {
  return sortBySpecs(frame, cols.map((c) => asc(c)));
}

function resolveEntityCols(frame: AnyFrame, explicit: string | undefined, fallback: string): readonly string[] {
  if (explicit !== undefined) return [ident(explicit)];
  const r = safeRoles(frame);
  if (
    r?.roles.entityKeys?.length &&
    (!r.inferred.includes("entityKeys") || !((frame as unknown as { readonly cols?: readonly { readonly name: string }[] }).cols ?? []).some((c) => c.name === fallback))
  ) {
    return r.roles.entityKeys;
  }
  return [fallback];
}

function effectiveBucketTz(
  colRt: RType | undefined,
  durKind: "fixed" | "calendar",
  durNs: bigint,
  tz: string | undefined,
): string | undefined {
  if (colRt?.kind === "date") return undefined;
  return tz ?? (colRt?.kind === "time" && (durKind === "calendar" || durNs >= DAY_NS) && zoneOf(colRt) === undefined ? "UTC" : undefined);
}

function retentionBucketExpr(
  colExpr: Expr<C.ValidType, boolean>,
  every: DurationInput,
  dur: ReturnType<typeof duration>,
  colRt: RType | undefined,
  tz: string | undefined,
  weekStart: WeekStart,
): Expr<C.ValidType, boolean> {
  if (dur.kind === "calendar") {
    const resolvedTz = effectiveBucketTz(colRt, "calendar", 0n, tz);
    const dtAcc = (colExpr as unknown as {
      dt: { floor(e: DurationInput, o?: { readonly tz?: string }): Expr<C.ValidType, boolean> };
    }).dt;
    return resolvedTz !== undefined ? dtAcc.floor(every, { tz: resolvedTz }) : dtAcc.floor(every);
  }
  const durNs = BigInt(dur.ns);
  if (weekStart !== "epoch" && durNs >= WEEK_NS && durNs % WEEK_NS === 0n) {
    const shiftDur: FixedDurationInput = weekStart === "monday" ? "4d" : "3d";
    const resolvedTz = effectiveBucketTz(colRt, "fixed", durNs, tz);
    const dtFloor = (expr: Expr<C.ValidType, boolean>, step: FixedDurationInput): Expr<C.ValidType, boolean> => {
      const dtAcc = (expr as unknown as {
        dt: { floor(e: FixedDurationInput, o?: { readonly tz?: string }): Expr<C.ValidType, boolean> };
      }).dt;
      return resolvedTz !== undefined ? dtAcc.floor(step, { tz: resolvedTz }) : dtAcc.floor(step);
    };
    if (colRt?.kind === "date") {
      const shifted = (colExpr as unknown as { minus(d: FixedDurationInput): Expr<C.ValidType, boolean> }).minus(shiftDur);
      const floored = dtFloor(shifted, every as FixedDurationInput);
      return (floored as unknown as { plus(d: FixedDurationInput): Expr<C.ValidType, boolean> }).plus(shiftDur);
    }
    const dayStart = floorExpr(colExpr, "1d", DAY_NS, colRt, tz);
    const noon = (dayStart as unknown as { plus(d: FixedDurationInput): Expr<C.ValidType, boolean> }).plus("12h");
    const shifted = (noon as unknown as { minus(d: FixedDurationInput): Expr<C.ValidType, boolean> }).minus(shiftDur);
    const floored = dtFloor(shifted, every as FixedDurationInput);
    const unshifted = (floored as unknown as {
      plus(d: FixedDurationInput): { plus(d: FixedDurationInput): Expr<C.ValidType, boolean> };
    })
      .plus("12h")
      .plus(shiftDur);
    return dtFloor(unshifted, "1d");
  }
  return floorExpr(colExpr, every as FixedDurationInput, durNs, colRt, tz);
}

function calendarOffsetExpr(
  later: Expr<C.ValidType, boolean>,
  earlier: Expr<C.ValidType, boolean>,
  months: number,
  colRt: RType | undefined,
  tz: string | undefined,
): Expr<TFloat, boolean> {
  const effectiveTz = effectiveBucketTz(colRt, "calendar", 0n, tz);
  const bucketTz = effectiveTz ?? (colRt?.kind === "date" ? "UTC" : undefined);
  const tzOpt = bucketTz !== undefined ? { tz: bucketTz } : undefined;
  const dtYM = (e: Expr<C.ValidType, boolean>) => {
    const acc = (e as unknown as {
      dt: {
        year(o?: { readonly tz?: string }): Expr<TInt, boolean>;
        month(o?: { readonly tz?: string }): Expr<TInt, boolean>;
      };
    }).dt;
    const y = tzOpt ? acc.year(tzOpt) : acc.year();
    const m = tzOpt ? acc.month(tzOpt) : acc.month();
    return y.cast(t.Float64).mul(12).add(m.cast(t.Float64));
  };
  const diffMonths = dtYM(later).sub(dtYM(earlier));
  return months === 1 ? (diffMonths as unknown as Expr<TFloat, boolean>) : (diffMonths.div(months).round(0) as unknown as Expr<TFloat, boolean>);
}

function elapsedSecondsExpr(
  later: Expr<C.ValidType, boolean>,
  earlier: Expr<C.ValidType, boolean>,
  colRt: RType | undefined,
): Expr<TFloat, boolean> {
  const dtAcc = (later as unknown as {
    dt: { diff(other: unknown, unit: "s" | "d"): Expr<TFloat, boolean> };
  }).dt;
  if (colRt?.kind === "date") {
    return dtAcc.diff(earlier, "d").mul(86400) as unknown as Expr<TFloat, boolean>;
  }
  return dtAcc.diff(earlier, "s");
}

function matchPredicate(
  r: RowOf<DynamicSchema>,
  matcher: string | EventPredicate,
  eventCol: string,
  caller: string,
  label: string,
): Expr<TBool, boolean> {
  if (typeof matcher === "string") {
    const col = r[eventCol] as unknown as { cast(type: unknown): { eq(v: string): Expr<TBool, boolean> } };
    return col.cast(t.String).eq(matcher);
  }
  const out = matcher(r);
  if (!out || typeof out !== "object" || typeof (out as { fillNull?: unknown }).fillNull !== "function") {
    fail("E-TYPE", `${caller}({ ${label} }) predicate must return a boolean chdf expression.`);
  }
  return out as unknown as Expr<TBool, boolean>;
}

function validateMatcher(val: unknown, caller: string, label: string): string | EventPredicate {
  if (typeof val === "string") {
    if (val.length === 0) fail("E-TYPE", `${caller}({ ${label} }) event name must be non-empty.`);
    return val;
  }
  if (typeof val === "function") return val as EventPredicate;
  return fail("E-TYPE", `${caller}({ ${label} }) must be an event name string or predicate (r) => BoolValue.`);
}

/**
 * Acklam (2003) inverse standard normal CDF `Phi^{-1}(p)` for `p in (0, 1)`.
 * Relative accuracy `< 1.15e-9` across the entire domain; zero runtime dependencies.
 */
function normalQuantile(p: number): number {
  const a1 = -3.969683028665376e1;
  const a2 = 2.209460984245205e2;
  const a3 = -2.759285104469687e2;
  const a4 = 1.38357751867269e2;
  const a5 = -3.066479806614716e1;
  const a6 = 2.506628277459239;

  const b1 = -5.447609879822406e1;
  const b2 = 1.615858368580409e2;
  const b3 = -1.556989798598866e2;
  const b4 = 6.680131188771972e1;
  const b5 = -1.328068155288572e1;

  const c1 = -7.784894002430293e-3;
  const c2 = -3.223964580411365e-1;
  const c3 = -2.400758277161838;
  const c4 = -2.549732539343734;
  const c5 = 4.374664141464968;
  const c6 = 2.938163982698783;

  const d1 = 7.784695709041462e-3;
  const d2 = 3.224671290700398e-1;
  const d3 = 2.445134137142996;
  const d4 = 3.754408661907416;

  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) / ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q) /
      (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) / ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
}

// ---------------------------------------------------------------------------
// 1. Event Schema Role Preset (`eventRoles`)
// ---------------------------------------------------------------------------

/**
 * Semantic role overlay for product/web event tables (`eventTime`, `entityKeys` for user/actor,
 * optional `dimensions` for event/channel/variant, and `measures` for additive revenue/value or non-additive metrics).
 * Pass to `frame.withRoles(analytics.eventRoles(...))` or `createModel(..., { roles: analytics.eventRoles(...) })`.
 */
export const eventRoles: (opts?: EventRolesOptions) => ScopedRoles<never> = /* @__PURE__ */ takes(
  "analytics.eventRoles",
  "1 time on entity tieBreakSeq uniqueOrder event channel variant dimensions measure measures nonAdditive currency currencyColumn unit",
  (opts: EventRolesOptions = {}): ScopedRoles<never> => {
    const timeCol = resolveTimeAlias(opts.on, opts.time, "analytics.eventRoles", "time") ?? "timestamp";
    const entityCols =
      opts.entity !== undefined ? strListOf(opts.entity, "analytics.eventRoles", "entity") : ["user_id"];
    if (entityCols.length === 0) {
      fail("E-TYPE", "analytics.eventRoles({ entity }) must contain at least one column.");
    }
    const uniqueOrder = requireBool(opts.uniqueOrder, false, "analytics.eventRoles", "uniqueOrder");
    const tieBreakSeq = opts.tieBreakSeq !== undefined ? ident(opts.tieBreakSeq) : undefined;
    if (opts.currency !== undefined && typeof opts.currency !== "string") {
      fail("E-TYPE", "analytics.eventRoles({ currency }) must be a string.");
    }
    if (opts.unit !== undefined && typeof opts.unit !== "string") {
      fail("E-TYPE", "analytics.eventRoles({ unit }) must be a string.");
    }
    const currencyColumn = opts.currencyColumn !== undefined ? ident(opts.currencyColumn) : undefined;

    const dimNames = dedupe([
      ...(opts.event !== undefined ? [ident(opts.event)] : []),
      ...(opts.channel !== undefined ? [ident(opts.channel)] : []),
      ...(opts.variant !== undefined ? [ident(opts.variant)] : []),
      ...strListOf(opts.dimensions, "analytics.eventRoles", "dimensions"),
    ]);
    const dimensions: (readonly [string, Dimension])[] = dimNames.map((col) =>
      Object.freeze([col, Object.freeze({ enabled: true as const })] as const),
    );

    const seenMeasures = new Set<string>();
    const measures: (readonly [string, Measure])[] = [];
    const additiveNames = [
      ...(opts.measure !== undefined ? [ident(opts.measure)] : []),
      ...strListOf(opts.measures, "analytics.eventRoles", "measures"),
    ];
    for (const col of additiveNames) {
      if (seenMeasures.has(col)) {
        fail("E-TYPE", `analytics.eventRoles() declared measure column ${JSON.stringify(col)} more than once.`);
      }
      seenMeasures.add(col);
      measures.push(
        Object.freeze([
          col,
          Object.freeze({
            kind: "additive" as const,
            ...(opts.currency !== undefined ? { currency: opts.currency } : {}),
            ...(currencyColumn !== undefined ? { currencyColumn } : {}),
            ...(opts.unit !== undefined ? { unit: opts.unit } : {}),
          }),
        ] as const),
      );
    }

    const nonAddNames = strListOf(opts.nonAdditive, "analytics.eventRoles", "nonAdditive");
    for (const col of nonAddNames) {
      if (seenMeasures.has(col)) {
        fail("E-TYPE", `analytics.eventRoles() declared measure column ${JSON.stringify(col)} more than once.`);
      }
      seenMeasures.add(col);
      measures.push(
        Object.freeze([
          col,
          Object.freeze({
            kind: "nonAdditive" as const,
            reason: "Non-additive analytics metric cannot be summed or averaged across rows.",
          }),
        ] as const),
      );
    }

    return Object.freeze({
      eventTime: timeCol,
      entityKeys: Object.freeze(entityCols),
      ...(tieBreakSeq !== undefined ? { tieBreakSeq } : {}),
      ...(uniqueOrder ? { uniqueOrder: true as const } : {}),
      ...(dimensions.length > 0 ? { dimensions: Object.freeze(dimensions) } : {}),
      ...(measures.length > 0 ? { measures: Object.freeze(measures) } : {}),
    }) as unknown as ScopedRoles<never>;
  },
);

// ---------------------------------------------------------------------------
// 2. Multi-Step Conversion Funnel (`funnel` via ClickHouse `windowFunnel`)
// ---------------------------------------------------------------------------

interface NormalizedStep {
  readonly prefix: string;
  readonly match: string | EventPredicate;
  readonly usesEventCol: boolean;
}

const VALID_FUNNEL_MODES = /* @__PURE__ */ new Set<FunnelMode>(["default", "strict_deduplication", "strict_order", "strict_increase"]);

function normalizeFunnelSteps(rawSteps: unknown): readonly NormalizedStep[] {
  if (!Array.isArray(rawSteps) || rawSteps.length < 2) {
    fail("E-TYPE", "analytics.funnel({ steps }) must be an array of at least 2 funnel steps.");
  }
  if (rawSteps.length > MAX_FUNNEL_STEPS) {
    fail("E-TYPE", `analytics.funnel({ steps }) supports at most ${MAX_FUNNEL_STEPS} steps (ClickHouse windowFunnel limit), got ${rawSteps.length}.`);
  }
  const seenPrefixes = new Set<string>();
  const out: NormalizedStep[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const item = rawSteps[i];
    let prefix: string;
    let match: string | EventPredicate;
    if (typeof item === "string") {
      if (item.length === 0) fail("E-TYPE", `analytics.funnel({ steps[${i}] }) event name must be non-empty.`);
      prefix = `step_${i + 1}`;
      match = item;
    } else if (typeof item === "function") {
      prefix = `step_${i + 1}`;
      match = item as EventPredicate;
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      for (const key of Object.keys(obj)) {
        if (key !== "name" && key !== "match") {
          fail("E-TYPE", `analytics.funnel({ steps[${i}] }) has unknown key ${JSON.stringify(key)} (expected "name" and "match").`);
        }
      }
      prefix = ident(obj["name"]);
      match = validateMatcher(obj["match"], "analytics.funnel", `steps[${i}].match`);
    } else {
      return fail("E-TYPE", `analytics.funnel({ steps[${i}] }) must be an event name string, predicate function, or { name, match }.`);
    }
    if (seenPrefixes.has(prefix)) {
      fail("E-TYPE", `analytics.funnel({ steps }) has duplicate step name ${JSON.stringify(prefix)}.`);
    }
    seenPrefixes.add(prefix);
    out.push({ prefix, match, usesEventCol: typeof match === "string" });
  }
  return out;
}

/**
 * Multi-step conversion funnel built on chdf's core `windowFunnel(...)` reduction (works on ClickHouse, `LocalFrame`, and Safe Mode).
 *
 * Computes each entity's maximum funnel stage reached within `window`, then aggregates (grouped by optional `by`) into:
 * - `<step>_users`: count of entities reaching step `k` (`additive`)
 * - `<step>_rate`: overall conversion `<step>_users / <step1>_users` (`ratio`, zero-guarded)
 * - `<step>_conv` (`k >= 2`): step-to-step conversion `<step>_users / <prev>_users` (`ratio`, zero-guarded)
 * - `<step>_dropoff` (`k >= 2`): step drop-off `1 - <step>_conv` (`nonAdditive`, zero-guarded)
 */
export const funnel: {
  <
    F extends FrameLike,
    const Steps extends readonly NamedFunnelStep[],
    const By extends string | readonly string[] | undefined = undefined,
  >(
    frame: F,
    opts: FunnelOptions<Steps, By>,
  ): SameFrame<F, FunnelSchema<SchemaOfFrame<F>, Steps, By>>;
  <
    F extends FrameLike,
    const Steps extends readonly FunnelStep[],
    const By extends string | readonly string[] | undefined = undefined,
  >(
    frame: F,
    opts: FunnelOptions<Steps, By>,
  ): SameFrame<F, FunnelSchema<SchemaOfFrame<F>, Steps, By>>;
  <const Steps extends readonly NamedFunnelStep[], const By extends string | readonly string[] | undefined = undefined>(
    opts: FunnelOptions<Steps, By>,
  ): <S extends Schema = DynamicSchema>(frame: Frame<S>) => Frame<FunnelSchema<S, Steps, By>>;
  <const Steps extends readonly FunnelStep[], const By extends string | readonly string[] | undefined = undefined>(
    opts: FunnelOptions<Steps, By>,
  ): <S extends Schema = DynamicSchema>(frame: Frame<S>) => Frame<FunnelSchema<S, Steps, By>>;
} = /* @__PURE__ */ dualFrame(
  "analytics.funnel",
  "steps window entity time on event by mode",
  <const Steps extends readonly FunnelStep[], const By extends string | readonly string[] | undefined = undefined>(
    opts: FunnelOptions<Steps, By>,
  ): (<S extends Schema = DynamicSchema>(frame: Frame<S>) => Frame<FunnelSchema<S, Steps, By>>) => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "analytics.funnel() takes an options record.");
    const steps = normalizeFunnelSteps(opts.steps);
    if (opts.window === undefined) fail("E-TYPE", "analytics.funnel({ window }) is required (e.g. \"1h\", \"24h\", \"7d\").");
    const dur = fixedDuration(opts.window);
    const windowNs = BigInt(dur.ns);
    if (windowNs <= 0n) fail("E-TYPE", "analytics.funnel({ window }) must be a positive duration.");
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "analytics.funnel", "time");
    const eventCol = ident(opts.event ?? "event");
    const byCols = dedupe(strListOf(opts.by, "analytics.funnel", "by"));
    const mode = opts.mode ?? "default";
    if (!VALID_FUNNEL_MODES.has(mode)) {
      fail(
        "E-TYPE",
        `analytics.funnel({ mode }) must be "default", "strict_deduplication", "strict_order", or "strict_increase", got ${JSON.stringify(mode)}.`,
      );
    }
    const needsEventCol = steps.some((s) => s.usesEventCol);

    return (<S extends Schema = DynamicSchema>(frame: Frame<S>) => {
      requireFrame(frame, "analytics.funnel");
      const entityCol = resolveSingleEntityCol(frame, opts.entity, "user_id");
      const timeCol = resolveTimeCol(frame, explicitTime, "timestamp");
      requireCol(frame, entityCol, { caller: "analytics.funnel", label: "entity" });
      requireTemporalCol(frame, timeCol, "analytics.funnel", "time");
      if (needsEventCol) requireCol(frame, eventCol, { caller: "analytics.funnel", label: "event" });
      for (const c of byCols) requireCol(frame, c, { caller: "analytics.funnel", label: "by" });

      const stageCol = "__ana_stage";
      const perEntityKeys = dedupe([...byCols, entityCol]);

      const perEntity = (frame as Frame<S>)
        .untyped()
        .groupBy(perEntityKeys)
        .agg((r) => {
          const conds = steps.map((s, idx) =>
            matchPredicate(r, s.match, eventCol, "analytics.funnel", `steps[${idx}]`).fillNull(false),
          );
          const wfExpr = windowFunnel({
            window: opts.window,
            on: r[timeCol]! as never,
            conditions: conds as never,
            ...(mode !== "default" ? { mode } : {}),
          });
          return { [stageCol]: wfExpr as unknown as C.AggValue };
        });

      const aggCounts = (r: RowOf<DynamicSchema>) => {
        const stage = r[stageCol]!;
        const rec: Record<string, C.AggValue> = {};
        for (let i = 0; i < steps.length; i++) {
          rec[`${steps[i]!.prefix}_users`] = count().where(stage.ge(i + 1));
        }
        return rec;
      };

      const countsFrame = perEntity.groupBy(byCols).agg(aggCounts);

      const withRates = countsFrame.assign((r) => {
        const firstUsersCol = `${steps[0]!.prefix}_users`;
        const s1 = r[firstUsersCol]!.cast(t.Float64);
        const rec: Record<string, C.RowValue> = {};
        for (let i = 0; i < steps.length; i++) {
          const pfx = steps[i]!.prefix;
          const sk = r[`${pfx}_users`]!.cast(t.Float64);
          rec[`${pfx}_rate`] = when([[s1.gt(0), sk.div(s1)]], lit(0, t.Float64));
          if (i > 0) {
            const prevPfx = steps[i - 1]!.prefix;
            const sPrev = r[`${prevPfx}_users`]!.cast(t.Float64);
            const conv = when([[sPrev.gt(0), sk.div(sPrev)]], lit(0, t.Float64));
            rec[`${pfx}_conv`] = conv;
            rec[`${pfx}_dropoff`] = when([[sPrev.gt(0), lit(1, t.Float64).sub(sk.div(sPrev))]], lit(0, t.Float64));
          }
        }
        return rec;
      });

      const firstUsersCol = `${steps[0]!.prefix}_users`;
      const roleMeasures: (readonly [string, Measure])[] = [];
      for (let i = 0; i < steps.length; i++) {
        const pfx = steps[i]!.prefix;
        const usersCol = `${pfx}_users`;
        roleMeasures.push(Object.freeze([usersCol, Object.freeze({ kind: "additive" as const })] as const));
        roleMeasures.push(
          Object.freeze([
            `${pfx}_rate`,
            Object.freeze({ kind: "ratio" as const, numerator: usersCol, denominator: firstUsersCol }),
          ] as const),
        );
        if (i > 0) {
          const prevUsersCol = `${steps[i - 1]!.prefix}_users`;
          roleMeasures.push(
            Object.freeze([
              `${pfx}_conv`,
              Object.freeze({ kind: "ratio" as const, numerator: usersCol, denominator: prevUsersCol }),
            ] as const),
          );
          roleMeasures.push(
            Object.freeze([
              `${pfx}_dropoff`,
              Object.freeze({
                kind: "nonAdditive" as const,
                reason: "Funnel step drop-off rates cannot be summed or averaged across groups.",
              }),
            ] as const),
          );
        }
      }

      const out = withOptionalRoles(withRates, { measures: Object.freeze(roleMeasures) });
      return byCols.length > 0 ? sortByAsc(out, byCols) : out;
    }) as unknown as <S extends Schema = DynamicSchema>(frame: Frame<S>) => Frame<FunnelSchema<S, Steps, By>>;
  },
);

// ---------------------------------------------------------------------------
// 3. N-Period Cohort Retention Matrix (`retention`)
// ---------------------------------------------------------------------------

/**
 * N-period cohort retention matrix (`cohort`, `cohort_size`, `p0..pN`, `r0..rN`).
 *
 * Assigns each entity to its first qualifying `startEvent` bucket (`every`, default `"1d"`),
 * counts unique returning entities per period offset `0..periods` (users with multiple events in the same bucket
 * are counted once; users who never return remain in `cohort_size` and yield `0`, never `NULL`), and tags
 * retention rates `r0..rN` via `withRoles()` as `ratio` measures so `rollup()` recomputes `sum(pK) / sum(cohort_size)`.
 */
export const retention: {
  <
    F extends FrameLike,
    const Periods extends number = number,
    const By extends string | readonly string[] | undefined = undefined,
    const Time extends string | undefined = undefined,
  >(
    frame: F,
    opts: RetentionOptions<Periods, By, Time>,
  ): SameFrame<F, RetentionSchema<SchemaOfFrame<F>, Periods, By, Time>>;
  <
    const Periods extends number = number,
    const By extends string | readonly string[] | undefined = undefined,
    const Time extends string | undefined = undefined,
  >(
    opts: RetentionOptions<Periods, By, Time>,
  ): <S extends Schema = DynamicSchema>(frame: Frame<S>) => Frame<RetentionSchema<S, Periods, By, Time>>;
} = /* @__PURE__ */ dualFrame(
  "analytics.retention",
  "periods every weekStart tz entity time on event startEvent returnEvent by",
  <
    const Periods extends number = number,
    const By extends string | readonly string[] | undefined = undefined,
    const Time extends string | undefined = undefined,
  >(
    opts: RetentionOptions<Periods, By, Time>,
  ): (<S extends Schema = DynamicSchema>(frame: Frame<S>) => Frame<RetentionSchema<S, Periods, By, Time>>) => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "analytics.retention() takes an options record.");
    if (
      typeof opts.periods !== "number" ||
      !Number.isSafeInteger(opts.periods) ||
      opts.periods < 1 ||
      opts.periods > MAX_RETENTION_PERIODS
    ) {
      fail(
        "E-TYPE",
        `analytics.retention({ periods }) must be an integer between 1 and ${MAX_RETENTION_PERIODS}, got ${String(opts.periods)}.`,
      );
    }
    const every = opts.every ?? "1d";
    const dur = duration(every);
    const calMonths = dur.kind === "calendar" ? BigInt(dur.months) : 0n;
    const durNs = dur.kind === "fixed" ? BigInt(dur.ns) : 0n;
    if ((dur.kind === "calendar" && calMonths <= 0n) || (dur.kind === "fixed" && durNs <= 0n)) {
      fail("E-TYPE", "analytics.retention({ every }) must be a positive duration.");
    }
    const weekStart: WeekStart = opts.weekStart ?? "monday";
    if (weekStart !== "monday" && weekStart !== "sunday" && weekStart !== "epoch") {
      fail("E-TYPE", `analytics.retention({ weekStart }) must be "monday", "sunday", or "epoch", got ${JSON.stringify(weekStart)}.`);
    }
    const stepSeconds = Number(durNs) / 1e9;
    const calMonthsNum = Number(calMonths);
    const tz = requireTz(opts.tz, "analytics.retention");
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "analytics.retention", "time");
    const eventCol = ident(opts.event ?? "event");
    const byCols = dedupe(strListOf(opts.by, "analytics.retention", "by"));
    const startEvent =
      opts.startEvent !== undefined ? validateMatcher(opts.startEvent, "analytics.retention", "startEvent") : undefined;
    const returnEvent =
      opts.returnEvent !== undefined
        ? validateMatcher(opts.returnEvent, "analytics.retention", "returnEvent")
        : undefined;
    const needsEventCol = typeof startEvent === "string" || typeof returnEvent === "string";

    return (<S extends Schema = DynamicSchema>(frame: Frame<S>) => {
      requireFrame(frame, "analytics.retention");
      const entityCol = resolveSingleEntityCol(frame, opts.entity, "user_id");
      const timeCol = resolveTimeCol(frame, explicitTime, "timestamp");
      requireCol(frame, entityCol, { caller: "analytics.retention", label: "entity" });
      const timeRt = requireTemporalCol(frame, timeCol, "analytics.retention", "time");
      if (needsEventCol) requireCol(frame, eventCol, { caller: "analytics.retention", label: "event" });
      for (const c of byCols) requireCol(frame, c, { caller: "analytics.retention", label: "by" });
      if (timeRt?.kind === "date" && dur.kind === "fixed" && durNs < DAY_NS) {
        fail("E-TYPE", `analytics.retention({ every: ${JSON.stringify(every)} }) requires a DateTime/DateTime64 column for sub-day buckets.`);
      }

      const base = (frame as Frame<S>).untyped().filter((r) => r[timeCol]!.notNull());
      const bucketCol = "__ana_bucket";
      const entityKeys = dedupe([...byCols, entityCol]);

      const startSource =
        startEvent !== undefined
          ? base.filter((r) => matchPredicate(r, startEvent, eventCol, "analytics.retention", "startEvent"))
          : base;

      const cohorts = startSource
        .assign((r) => ({
          [bucketCol]: retentionBucketExpr(r[timeCol]!, every, dur, timeRt, tz, weekStart),
        }))
        .groupBy(entityKeys)
        .agg((r) => ({
          cohort: r[bucketCol]!.min(),
        }));

      const returnSource =
        returnEvent !== undefined
          ? base.filter((r) => matchPredicate(r, returnEvent, eventCol, "analytics.retention", "returnEvent"))
          : base;

      const activity = returnSource
        .select((r) => {
          const rec: Record<string, C.RowValue> = {};
          for (const k of entityKeys) rec[k] = r[k]!;
          rec[bucketCol] = retentionBucketExpr(r[timeCol]!, every, dur, timeRt, tz, weekStart);
          return rec;
        })
        .distinct();

      const joined = cohorts
        .leftJoin(activity, { on: entityKeys, nullsEqual: true })
        .assign((r) => ({
          __ana_offset:
            dur.kind === "calendar"
              ? calendarOffsetExpr(r[bucketCol]!, r["cohort"]!, calMonthsNum, timeRt, tz)
              : elapsedSecondsExpr(r[bucketCol]!, r["cohort"]!, timeRt).div(stepSeconds).round(0),
        }));

      const groupKeys = [...byCols, "cohort"];
      const counts = joined.groupBy(groupKeys).agg((r) => {
        const ent = r[entityCol]!;
        const off = r["__ana_offset"]!;
        const rec: Record<string, C.AggValue> = {
          cohort_size: ent.nunique(),
        };
        for (let k = 0; k <= opts.periods; k++) {
          rec[`p${k}`] = ent.nunique().where(off.notNull().and(off.eq(k)));
        }
        return rec;
      });

      const withRates = counts.assign((r) => {
        const size = r["cohort_size"]!.cast(t.Float64);
        const rec: Record<string, C.RowValue> = {};
        for (let k = 0; k <= opts.periods; k++) {
          const pk = r[`p${k}`]!.cast(t.Float64);
          rec[`r${k}`] = when([[size.gt(0), pk.div(size)]], lit(0, t.Float64));
        }
        return rec;
      });

      const roleMeasures: (readonly [string, Measure])[] = [
        Object.freeze(["cohort_size", Object.freeze({ kind: "additive" as const })] as const),
      ];
      for (let k = 0; k <= opts.periods; k++) {
        roleMeasures.push(Object.freeze([`p${k}`, Object.freeze({ kind: "additive" as const })] as const));
        roleMeasures.push(
          Object.freeze([
            `r${k}`,
            Object.freeze({ kind: "ratio" as const, numerator: `p${k}`, denominator: "cohort_size" }),
          ] as const),
        );
      }

      return sortByAsc(withOptionalRoles(withRates, { measures: Object.freeze(roleMeasures) }), groupKeys);
    }) as unknown as <S extends Schema = DynamicSchema>(frame: Frame<S>) => Frame<RetentionSchema<S, Periods, By, Time>>;
  },
);

// ---------------------------------------------------------------------------
// 4. Causal Inactivity-Gap Sessionization (`sessionize`)
// ---------------------------------------------------------------------------

/**
 * Causal inactivity-gap sessionization using pure `shift()` + `cum()` window functions (`checkCausal().ok === true`).
 *
 * Starts a new session whenever `prev_ts IS NULL` or `(ts - prev_ts) > gap` (default `"30m"`),
 * assigns 1-based causal `session_num` (`cumSum(isNewSession)`), and builds deterministic `session_id`.
 * When `summarize: true`, aggregates into per-session `session_start`, `session_end`, `duration_s`, and `event_count`.
 */
export const sessionize: {
  <
    F extends FrameLike,
    const SessionNumCol extends string = "session_num",
    const SessionIdCol extends string = "session_id",
    const Summarize extends boolean = false,
    const Entity extends string | undefined = undefined,
    const By extends string | readonly string[] | undefined = undefined,
    const Time extends string | undefined = undefined,
  >(
    frame: F,
    opts?: SessionizeOptions<SessionNumCol, SessionIdCol, Summarize, Entity, By, Time>,
  ): SameFrame<
    F,
    SessionizeSchema<SchemaOfFrame<F>, SessionNumCol, SessionIdCol, Summarize, Entity, By, Time, EntityKeysOfFrame<F>>
  >;
  <
    S extends Schema = DynamicSchema,
    const SessionNumCol extends string = "session_num",
    const SessionIdCol extends string = "session_id",
    const Summarize extends boolean = false,
    const Entity extends string | undefined = undefined,
    const By extends string | readonly string[] | undefined = undefined,
    const Time extends string | undefined = undefined,
  >(
    opts?: SessionizeOptions<SessionNumCol, SessionIdCol, Summarize, Entity, By, Time>,
  ): FrameFn<S, SessionizeSchema<S, SessionNumCol, SessionIdCol, Summarize, Entity, By, Time>>;
} = /* @__PURE__ */ dualFrame(
  "analytics.sessionize",
  "gap entity time on sessionIdCol sessionNumCol summarize by tieBreak",
  <
    S extends Schema = DynamicSchema,
    const SessionNumCol extends string = "session_num",
    const SessionIdCol extends string = "session_id",
    const Summarize extends boolean = false,
    const Entity extends string | undefined = undefined,
    const By extends string | readonly string[] | undefined = undefined,
    const Time extends string | undefined = undefined,
  >(
    opts: SessionizeOptions<SessionNumCol, SessionIdCol, Summarize, Entity, By, Time> = {},
  ): FrameFn<S, SessionizeSchema<S, SessionNumCol, SessionIdCol, Summarize, Entity, By, Time>> => {
    const gap = opts.gap ?? "30m";
    const dur = fixedDuration(gap);
    const gapNs = BigInt(dur.ns);
    if (gapNs <= 0n) fail("E-TYPE", "analytics.sessionize({ gap }) must be a positive duration.");
    const gapSeconds = Number(gapNs) / 1e9;

    const explicitTime = resolveTimeAlias(opts.on, opts.time, "analytics.sessionize", "time");
    const sessionIdCol = ident(opts.sessionIdCol ?? "session_id");
    const sessionNumCol = ident(opts.sessionNumCol ?? "session_num");
    if (sessionIdCol === sessionNumCol) {
      fail("E-TYPE", `analytics.sessionize() sessionIdCol and sessionNumCol must differ (both were ${JSON.stringify(sessionIdCol)}).`);
    }
    const summarize = requireBool(opts.summarize, false, "analytics.sessionize", "summarize");
    const byCols = dedupe(strListOf(opts.by, "analytics.sessionize", "by"));
    const tieBreakCols = dedupe(strListOf(opts.tieBreak, "analytics.sessionize", "tieBreak"));

    return ((frame: Frame<S>) => {
      requireFrame(frame, "analytics.sessionize");
      const entityCols = resolveEntityCols(frame, opts.entity, "user_id");
      const timeCol = resolveTimeCol(frame, explicitTime, "timestamp");
      for (const c of entityCols) requireCol(frame, c, { caller: "analytics.sessionize", label: "entity" });
      const timeRt = requireTemporalCol(frame, timeCol, "analytics.sessionize", "time");
      for (const c of byCols) requireCol(frame, c, { caller: "analytics.sessionize", label: "by" });
      for (const c of tieBreakCols) requireCol(frame, c, { caller: "analytics.sessionize", label: "tieBreak" });

      const raw = (frame as Frame<S>).untyped();
      const curRoles = safeRoles(raw);
      const partKeys = dedupe([...byCols, ...entityCols]);
      const hasAnnotatedTime =
        curRoles !== undefined &&
        curRoles.roles.eventTime === timeCol &&
        !curRoles.inferred.includes("eventTime");

      let cur: Frame<DynamicSchema> = raw.filter((r) => r[timeCol]!.notNull());
      if (!hasAnnotatedTime) {
        cur = withOptionalRoles(cur, { eventTime: timeCol });
      }

      const partSet = new Set(partKeys);
      const declaredOrderCols =
        tieBreakCols.length > 0
          ? tieBreakCols
          : curRoles?.roles.tieBreakSeq !== undefined
            ? [curRoles.roles.tieBreakSeq]
            : [];
      const orderCols = dedupe([timeCol, ...declaredOrderCols]);
      const orderSet = new Set([...partKeys, ...orderCols]);
      const declaredEntities = curRoles?.roles.entityKeys ?? [];
      const alreadyUniqueOrdered =
        curRoles !== undefined &&
        ((curRoles.roles.uniqueOrder === true &&
          curRoles.roles.eventTime === timeCol &&
          declaredEntities.length > 0 &&
          declaredEntities.every((k) => partSet.has(k))) ||
          (curRoles.roles.uniqueKeys === true &&
            declaredEntities.length > 0 &&
            declaredEntities.every((k) => orderSet.has(k))) ||
          (curRoles.roles.tieBreakSeq !== undefined &&
            curRoles.roles.eventTime === timeCol &&
            orderSet.has(curRoles.roles.tieBreakSeq) &&
            declaredEntities.length > 0 &&
            declaredEntities.every((k) => partSet.has(k))));

      const sPrevTs = "__ana_prev_ts";
      const sIsNew = "__ana_is_new";

      const assignSessionIds = (base: Frame<DynamicSchema>, scope: { readonly by: readonly string[]; readonly orderBy: readonly unknown[] }): Frame<DynamicSchema> =>
        base
          .assign((r) => ({
            [sPrevTs]: r[timeCol]!.shift(1, scope as never),
          }))
          .assign((r) => {
            const prev = r[sPrevTs]!;
            const gapExceeded = elapsedSecondsExpr(r[timeCol]!, prev, timeRt).gt(gapSeconds);
            return {
              [sIsNew]: when([[prev.isNull().or(gapExceeded), lit(1, t.UInt64)]], lit(0, t.UInt64)),
            };
          })
          .assign((r) => ({
            [sessionNumCol]: r[sIsNew]!.sum().cum(scope as never),
          }))
          .assign((r) => {
            const head = r[partKeys[0]!]!.cast(t.String).fillNull("");
            const rest: unknown[] = [];
            for (let i = 1; i < partKeys.length; i++) {
              rest.push(":", r[partKeys[i]!]!.cast(t.String).fillNull(""));
            }
            rest.push(":", r[sessionNumCol]!.cast(t.String));
            return {
              [sessionIdCol]: (
                head.str as unknown as { concat(...args: unknown[]): Expr<TStr, false> }
              ).concat(...rest),
            };
          })
          .drop(sPrevTs, sIsNew);

      let tagged: Frame<DynamicSchema>;
      if (alreadyUniqueOrdered) {
        const scope = { by: partKeys, orderBy: orderCols.map((c) => asc(c)) };
        tagged = assignSessionIds(cur, scope);
      } else {
        // Same-timestamp events within a partition have gap 0 <= gapSeconds and always share one session.
        // Computing sessions over distinct (partKeys, timeCol) statically proves total order without fabricating uniqueOrder: true.
        const joinKeys = dedupe([...partKeys, timeCol]);
        const tsSessions = assignSessionIds(
          withOptionalRoles(
            cur
              .select((r) => {
                const rec: Record<string, C.RowValue> = {};
                for (const k of joinKeys) rec[k] = r[k]!;
                return rec;
              })
              .distinct(),
            { eventTime: timeCol },
          ),
          { by: partKeys, orderBy: [asc(timeCol)] },
        );
        const curCols = new Set(((cur as unknown as { readonly cols?: readonly { readonly name: string }[] }).cols ?? []).map((c) => c.name));
        const toDrop = [sessionNumCol, sessionIdCol].filter((c) => curCols.has(c));
        const left = toDrop.length > 0 ? cur.drop(...toDrop) : cur;
        tagged = left.join(tsSessions, { on: joinKeys, how: "inner", nullsEqual: true });
      }

      if (!summarize) {
        return tagged.typed<SessionizeSchema<S, SessionNumCol, SessionIdCol, Summarize, Entity, By, Time>>();
      }

      const summaryKeys = [...partKeys, sessionNumCol, sessionIdCol];
      const summarized = withOptionalRoles(
        tagged
          .groupBy(summaryKeys)
          .agg((r) => ({
            session_start: r[timeCol]!.min(),
            session_end: r[timeCol]!.max(),
            event_count: count(),
          }))
          .assign((r) => ({
            duration_s: elapsedSecondsExpr(r["session_end"]!, r["session_start"]!, timeRt),
          })),
        {
          measures: Object.freeze([
            Object.freeze(["event_count", Object.freeze({ kind: "additive" as const })] as const),
            Object.freeze([
              "duration_s",
              Object.freeze({
                kind: "nonAdditive" as const,
                unit: "s",
                reason: "Per-session duration is a session-level latency summary.",
              }),
            ] as const),
          ]),
        },
      );
      return sortByAsc(summarized, [...partKeys, sessionNumCol]).typed<
        SessionizeSchema<S, SessionNumCol, SessionIdCol, Summarize, Entity, By, Time>
      >();
    }) as FrameFn<S, SessionizeSchema<S, SessionNumCol, SessionIdCol, Summarize, Entity, By, Time>>;
  },
);

// ---------------------------------------------------------------------------
// 5. Active-User Stickiness (`dauMau`)
// ---------------------------------------------------------------------------

/**
 * Daily, trailing 7-day, and trailing 30-day active user counts and stickiness ratios:
 * `day`, `dau`, `wau`, `mau`, `dau_wau_ratio`, `dau_mau_ratio` (grouped by optional `by`).
 *
 * Counts exact distinct entities across `[day - 6d, day]` (`wau`) and `[day - 29d, day]` (`mau`)
 * (or approximate HLL distinct counts when `approx: true`), zero-guards ratios, and tags all outputs
 * as `nonAdditive` via `withRoles()` so `rollup()` never sums distinct active-user counts or averages ratios across days.
 */
export const dauMau: {
  <
    F extends FrameLike,
    const By extends string | readonly string[] | undefined = undefined,
    const Time extends string | undefined = undefined,
  >(
    frame: F,
    opts?: DauMauOptions<By, Time>,
  ): SameFrame<F, DauMauSchema<SchemaOfFrame<F>, By, Time>>;
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const Time extends string | undefined = undefined,
  >(
    opts?: DauMauOptions<By, Time>,
  ): FrameFn<S, DauMauSchema<S, By, Time>>;
} = /* @__PURE__ */ dualFrame(
  "analytics.dauMau",
  "entity time on by approx tz",
  <
    S extends Schema = DynamicSchema,
    const By extends string | readonly string[] | undefined = undefined,
    const Time extends string | undefined = undefined,
  >(
    opts: DauMauOptions<By, Time> = {},
  ): FrameFn<S, DauMauSchema<S, By, Time>> => {
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "analytics.dauMau", "time");
    const byCols = dedupe(strListOf(opts.by, "analytics.dauMau", "by"));
    const approx = requireBool(opts.approx, false, "analytics.dauMau", "approx");
    const tz = requireTz(opts.tz, "analytics.dauMau");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "analytics.dauMau");
      const entityCol = resolveSingleEntityCol(frame, opts.entity, "user_id");
      const timeCol = resolveTimeCol(frame, explicitTime, "timestamp");
      requireCol(frame, entityCol, { caller: "analytics.dauMau", label: "entity" });
      const timeRt = requireTemporalCol(frame, timeCol, "analytics.dauMau", "time");
      for (const c of byCols) requireCol(frame, c, { caller: "analytics.dauMau", label: "by" });

      const base = (frame as Frame<S>).untyped();
      const evDayCol = "__ana_ev_day";

      const dailyEntities = base
        .select((r) => {
          const rec: Record<string, C.RowValue> = {};
          for (const c of byCols) rec[c] = r[c]!;
          rec[evDayCol] = floorExpr(r[timeCol]!, "1d", DAY_NS, timeRt, tz);
          rec[entityCol] = r[entityCol]!;
          return rec;
        })
        .distinct();

      const days = dailyEntities
        .select((r) => {
          const rec: Record<string, C.RowValue> = {};
          for (const c of byCols) rec[c] = r[c]!;
          rec["day"] = r[evDayCol]!;
          return rec;
        })
        .distinct();

      const dayWindowWhere = (l: Readonly<Record<string, any>>, r: Readonly<Record<string, any>>) => {
        const diffDays = (l["day"]! as unknown as { dt: { diff(o: unknown, u: "d"): Expr<TFloat, boolean> } }).dt
          .diff(r[evDayCol]!, "d")
          .round(0);
        return [r[evDayCol]!.le(l["day"]! as never), diffDays.ge(0), diffDays.lt(30)];
      };

      const joined =
        byCols.length === 0
          ? days.crossJoin(dailyEntities, { where: dayWindowWhere as never })
          : days.join(dailyEntities, {
              on: byCols,
              how: "inner",
              nullsEqual: true,
              where: dayWindowWhere as never,
            });

      const groupKeys = [...byCols, "day"];
      const nuniqueOpt = approx ? { approx: true as const } : undefined;

      const grouped = joined.groupBy(groupKeys).agg((r) => {
        const ent = r[entityCol]!;
        const dayDiff = (r["day"]! as unknown as { dt: { diff(o: unknown, u: "d"): Expr<TFloat, boolean> } }).dt
          .diff(r[evDayCol]!, "d")
          .round(0);
        return {
          dau: (nuniqueOpt ? ent.nunique(nuniqueOpt) : ent.nunique()).where(r[evDayCol]!.eq(r["day"]! as never)),
          wau: (nuniqueOpt ? ent.nunique(nuniqueOpt) : ent.nunique()).where(dayDiff.ge(0).and(dayDiff.lt(7))),
          mau: nuniqueOpt ? ent.nunique(nuniqueOpt) : ent.nunique(),
        };
      });

      return sortByAsc(
        withOptionalRoles(
          grouped.assign((r) => {
            const dauF = r["dau"]!.cast(t.Float64);
            const wauF = r["wau"]!.cast(t.Float64);
            const mauF = r["mau"]!.cast(t.Float64);
            return {
              dau_wau_ratio: when([[wauF.gt(0), dauF.div(wauF)]], lit(0, t.Float64)),
              dau_mau_ratio: when([[mauF.gt(0), dauF.div(mauF)]], lit(0, t.Float64)),
            };
          }),
          {
            measures: Object.freeze([
              Object.freeze([
                "dau",
                Object.freeze({ kind: "nonAdditive" as const, reason: "Distinct active users are not additive across days." }),
              ] as const),
              Object.freeze([
                "wau",
                Object.freeze({ kind: "nonAdditive" as const, reason: "Trailing 7-day active users are not additive across days." }),
              ] as const),
              Object.freeze([
                "mau",
                Object.freeze({ kind: "nonAdditive" as const, reason: "Trailing 30-day active users are not additive across days." }),
              ] as const),
              Object.freeze([
                "dau_wau_ratio",
                Object.freeze({ kind: "nonAdditive" as const, reason: "DAU/WAU stickiness ratio cannot be summed or averaged across days." }),
              ] as const),
              Object.freeze([
                "dau_mau_ratio",
                Object.freeze({ kind: "nonAdditive" as const, reason: "DAU/MAU stickiness ratio cannot be summed or averaged across days." }),
              ] as const),
            ]),
          },
        ),
        groupKeys,
      );
    }) as unknown as FrameFn<S, DauMauSchema<S, By, Time>>;
  },
);

// ---------------------------------------------------------------------------
// 6. Causal Multi-Touch Marketing Attribution (`attribution`)
// ---------------------------------------------------------------------------

const VALID_ATTR_MODELS = /* @__PURE__ */ new Set<AttributionModel>(["last_touch", "first_touch", "time_decay"]);

const ATTRIBUTION_KEYS = [
  "model",
  "window",
  "halfLife",
  "entity",
  "touchTime",
  "convTime",
  "channel",
  "value",
  "by",
] as const;

interface ParsedAttributionOptions {
  readonly model: AttributionModel;
  readonly window: FixedDurationInput;
  readonly windowSeconds: number;
  readonly halfLifeSeconds: number;
  readonly channelCol: string;
  readonly valueCol: string | undefined;
  readonly byCols: readonly string[];
}

function parseAttributionOptions(
  opts: AttributionOptions<string, string | readonly string[] | undefined>,
): ParsedAttributionOptions {
  const model = opts.model ?? "last_touch";
  if (!VALID_ATTR_MODELS.has(model)) {
    fail(
      "E-TYPE",
      `analytics.attribution({ model }) must be "last_touch", "first_touch", or "time_decay", got ${JSON.stringify(model)}.`,
    );
  }

  const window = opts.window ?? "30d";
  const winDur = fixedDuration(window);
  const winNs = BigInt(winDur.ns);
  if (winNs <= 0n) fail("E-TYPE", "analytics.attribution({ window }) must be a positive duration.");
  const windowSeconds = Number(winNs) / 1e9;

  const halfLife = opts.halfLife ?? "7d";
  const hlDur = fixedDuration(halfLife);
  const hlNs = BigInt(hlDur.ns);
  if (hlNs <= 0n) fail("E-TYPE", "analytics.attribution({ halfLife }) must be a positive duration.");
  const halfLifeSeconds = Number(hlNs) / 1e9;

  if (opts.entity !== undefined) ident(opts.entity);
  if (opts.touchTime !== undefined) ident(opts.touchTime);
  if (opts.convTime !== undefined) ident(opts.convTime);
  const channelCol = ident(opts.channel ?? "channel");
  const valueCol = opts.value !== undefined ? ident(opts.value) : undefined;
  const byCols = dedupe(strListOf(opts.by, "analytics.attribution", "by"));

  return { model, window, windowSeconds, halfLifeSeconds, channelCol, valueCol, byCols };
}

function buildAttribution<
  L extends FrameLike,
  R extends MatchingFrame<L>,
  const Channel extends string = "channel",
  const By extends string | readonly string[] | undefined = undefined,
>(
  touches: L,
  conversions: R,
  opts: AttributionOptions<Channel, By> = {},
): SameFrame<L, AttributionSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, Channel, By>> {
  const touchesFrame = requireFrame(touches, "analytics.attribution", "touches");
  const convsFrame = requireFrame(conversions, "analytics.attribution", "conversions");
  const { model, window, windowSeconds, halfLifeSeconds, channelCol, valueCol, byCols } = parseAttributionOptions(opts);

  const entityCol = resolveSingleEntityCol(touchesFrame, opts.entity, resolveSingleEntityCol(convsFrame, opts.entity, "user_id"));
  const touchTimeCol = resolveTimeCol(touchesFrame, opts.touchTime, "timestamp");
  const convTimeCol = resolveTimeCol(convsFrame, opts.convTime, "timestamp");

  requireCol(touchesFrame, entityCol, { caller: "analytics.attribution", label: "entity" });
  const touchRt = requireTemporalCol(touchesFrame, touchTimeCol, "analytics.attribution", "touchTime");
  requireCol(touchesFrame, channelCol, { caller: "analytics.attribution", label: "channel" });

  requireCol(convsFrame, entityCol, { caller: "analytics.attribution", label: "entity" });
  const convRt = requireTemporalCol(convsFrame, convTimeCol, "analytics.attribution", "convTime");
  if (valueCol !== undefined) {
    requireCol(convsFrame, valueCol, { numeric: true, caller: "analytics.attribution", label: "value" });
  }
  for (const c of byCols) requireCol(convsFrame, c, { caller: "analytics.attribution", label: "by" });

  const sEntity = "__ana_attr_entity";
  const sTouchTs = "__ana_attr_touch_ts";
  const sConvTs = "__ana_attr_conv_ts";
  const sChannel = "__ana_attr_channel";
  const sVal = "__ana_attr_val";
  const sConvCnt = "__ana_attr_conv_cnt";
  const byAliases = byCols.map((_, i) => `__ana_attr_by_${i}`);

  const tClean = touchesFrame
    .untyped()
    .select((r) => ({
      [sEntity]: r[entityCol]!,
      [sTouchTs]: r[touchTimeCol]!,
      [sChannel]: r[channelCol]!,
    }));

  const cClean = convsFrame
    .untyped()
    .select((r) => {
      const rec: Record<string, C.RowValue> = {
        [sEntity]: r[entityCol]!,
        [sConvTs]: r[convTimeCol]!,
        [sVal]: valueCol !== undefined ? r[valueCol]!.cast(t.Float64) : lit(1, t.Float64),
      };
      for (let i = 0; i < byCols.length; i++) rec[byAliases[i]!] = r[byCols[i]!]!;
      return rec;
    });

  const groupAliases = [...byAliases, sChannel];
  let aggregated: Frame<DynamicSchema>;

  if (model === "last_touch") {
    const cRoled = withOptionalRoles(cClean, { eventTime: sConvTs });
    const tRoled = withOptionalRoles(tClean, { eventTime: sTouchTs });
    const matched = cRoled.asofJoin(tRoled, {
      on: [sEntity],
      time: [sConvTs, sTouchTs] as never,
      direction: "backward",
      allowExact: true,
      tolerance: window,
      how: "inner",
      tieBreak: sChannel,
    });

    aggregated = matched.groupBy(groupAliases).agg((r) => ({
      attributed_conversions: count().cast(t.Float64),
      attributed_value: r[sVal]!.cast(t.Float64).sum(),
    }));
  } else {
    // Group conversions by (entity, conv_ts, ...by) so each conversion key is statically proved unique (zero E-ORDER).
    // Identical-timestamp conversions for the same entity share the exact same qualifying prior touches.
    const perConvKeys = [sEntity, sConvTs, ...byAliases];
    const cGrouped = cClean.groupBy(perConvKeys).agg((r) => ({
      [sConvCnt]: count().cast(t.Float64),
      [sVal]: r[sVal]!.cast(t.Float64).sum(),
    }));

    const matched = cGrouped.join(tClean, {
      on: [sEntity],
      how: "inner",
      where: (l, r) => [
        r[sTouchTs]!.le(l[sConvTs]! as never),
        elapsedSecondsExpr(l[sConvTs]!, r[sTouchTs]!, convRt ?? touchRt).le(windowSeconds),
      ],
    });

    if (model === "first_touch") {
      const firstTouch = matched.groupBy(perConvKeys).agg((r) => ({
        [sChannel]: r[sChannel]!.argMin([r[sTouchTs]!, r[sChannel]!] as never),
        [sConvCnt]: r[sConvCnt]!.min(),
        [sVal]: r[sVal]!.min(),
      }));

      aggregated = firstTouch.groupBy(groupAliases).agg((r) => ({
        attributed_conversions: r[sConvCnt]!.cast(t.Float64).sum(),
        attributed_value: r[sVal]!.cast(t.Float64).sum(),
      }));
    } else {
      // time_decay: exponential weight exp(-ln(2) * age / halfLife), stabilized via per-conversion max-exponent shift
      // exp(rawExp - maxExp) so large age/halfLife ratios never underflow to 0.0, then normalized to 100% per conversion.
      const decayFactor = -Math.LN2 / halfLifeSeconds;
      const sRawExp = "__ana_attr_exp";
      const sMaxExp = "__ana_attr_max_exp";
      const sRawW = "__ana_attr_w";
      const sTotW = "__ana_attr_tot_w";
      const sCredit = "__ana_attr_credit";
      const sValCredit = "__ana_attr_val_credit";

      const weighted = matched
        .assign((r) => {
          const age = elapsedSecondsExpr(r[sConvTs]!, r[sTouchTs]!, convRt ?? touchRt);
          return {
            [sRawExp]: age.mul(decayFactor),
          };
        })
        .assign((r) => ({
          [sMaxExp]: r[sRawExp]!.max().over({ by: perConvKeys }),
        }))
        .assign((r) => ({
          [sRawW]: r[sRawExp]!.sub(r[sMaxExp]!).exp(),
        }))
        .assign((r) => ({
          [sTotW]: r[sRawW]!.sum().over({ by: perConvKeys }),
        }))
        .assign((r) => {
          const tot = r[sTotW]!.cast(t.Float64);
          const share = when([[tot.gt(0), r[sRawW]!.cast(t.Float64).div(tot)]], lit(0, t.Float64));
          return {
            [sCredit]: share.mul(r[sConvCnt]!.cast(t.Float64)),
            [sValCredit]: share.mul(r[sVal]!.cast(t.Float64)),
          };
        });

      aggregated = weighted.groupBy(groupAliases).agg((r) => ({
        attributed_conversions: r[sCredit]!.cast(t.Float64).sum(),
        attributed_value: r[sValCredit]!.cast(t.Float64).sum(),
      }));
    }
  }

  const sTotConv = "__ana_attr_tot_conv";
  const withShare = aggregated
    .assign((r) => ({
      [sTotConv]:
        byAliases.length > 0
          ? r["attributed_conversions"]!.cast(t.Float64).sum().over({ by: byAliases })
          : r["attributed_conversions"]!.cast(t.Float64).sum().over(),
    }))
    .assign((r) => {
      const tot = r[sTotConv]!.cast(t.Float64);
      const conv = r["attributed_conversions"]!.cast(t.Float64);
      return {
        conversion_share: when([[tot.gt(0), conv.div(tot)]], lit(0, t.Float64)),
      };
    })
    .drop(sTotConv);

  const projected = withShare.select((r) => {
    const rec: Record<string, C.RowValue> = {};
    for (let i = 0; i < byCols.length; i++) rec[byCols[i]!] = r[byAliases[i]!]!;
    rec[channelCol] = r[sChannel]!;
    rec["attributed_conversions"] = r["attributed_conversions"]!;
    rec["attributed_value"] = r["attributed_value"]!;
    rec["conversion_share"] = r["conversion_share"]!;
    return rec;
  });

  const sortKeys = [...byCols, channelCol];
  return sortByAsc(
    withOptionalRoles(projected, {
      measures: Object.freeze([
        Object.freeze(["attributed_conversions", Object.freeze({ kind: "additive" as const })] as const),
        Object.freeze(["attributed_value", Object.freeze({ kind: "additive" as const })] as const),
        Object.freeze([
          "conversion_share",
          Object.freeze({
            kind: "nonAdditive" as const,
            reason: "Channel attribution shares cannot be summed or averaged across strata.",
          }),
        ] as const),
      ]),
    }),
    sortKeys,
  ) as unknown as SameFrame<L, AttributionSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, Channel, By>>;
}

export interface AttributionFn {
  <
    L extends FrameLike,
    R extends MatchingFrame<L>,
    const Channel extends string = "channel",
    const By extends string | readonly string[] | undefined = undefined,
  >(
    touches: L,
    conversions: R,
    opts?: AttributionOptions<Channel, By>,
  ): SameFrame<L, AttributionSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, Channel, By>>;
  <
    R extends FrameLike,
    const Channel extends string = "channel",
    const By extends string | readonly string[] | undefined = undefined,
  >(
    conversions: R,
    opts?: AttributionOptions<Channel, By>,
  ): R extends { readonly sql: unknown }
    ? <S extends Schema>(touches: Frame<S>) => Frame<AttributionSchema<S, SchemaOfFrame<R>, Channel, By>>
    : <S extends Schema>(touches: LocalFrame<S>) => LocalFrame<AttributionSchema<S, SchemaOfFrame<R>, Channel, By>>;
}

/**
 * Causal marketing attribution joining `touches` to `conversions` within `window` (default `"30d"`):
 * - `"last_touch"` (default): causal backward `asofJoin` (`checkCausal().ok === true`) crediting the most recent prior touch.
 * - `"first_touch"`: credits the earliest qualifying prior touch within `[conv_time - window, conv_time]`.
 * - `"time_decay"`: exponential weights `exp(-ln(2) * (conv_time - touch_time) / halfLife)` normalized per conversion
 *   so credits sum to 100% of every attributed conversion and its value.
 *
 * Supports both direct `analytics.attribution(touches, conversions, opts?)` and curried `touches.pipe(analytics.attribution(conversions, opts?))` (decision 0228).
 * Returns `[...by, channel, attributed_conversions, attributed_value, conversion_share]` with `conversion_share`
 * tagged `nonAdditive` via `withRoles()`.
 */
export const attribution: AttributionFn = /* @__PURE__ */ takes(
  "analytics.attribution",
  "3 model window halfLife entity touchTime convTime channel value by",
  ((...args: unknown[]): unknown => {
    if (args.length === 0) {
      requireFrame(undefined, "analytics.attribution", "touches");
    }
    if (args.length === 1) {
      const conversions = requireFrame(args[0], "analytics.attribution", "conversions");
      return (touches: AnyFrame) => buildAttribution(touches, conversions, {});
    }
    if (args.length === 2) {
      if (isFrameLike(args[1])) {
        return buildAttribution(args[0] as AnyFrame, args[1], {});
      }
      if (args[1] === undefined || isPlainRecord(args[1])) {
        const conversions = requireFrame(args[0], "analytics.attribution", "conversions");
        const opts = given(args[1], "analytics.attribution", ...ATTRIBUTION_KEYS) as AttributionOptions;
        parseAttributionOptions(opts);
        return (touches: AnyFrame) => buildAttribution(touches, conversions, opts);
      }
      requireFrame(args[1], "analytics.attribution", "conversions");
    }
    return buildAttribution(args[0] as AnyFrame, args[1] as AnyFrame, (args[2] ?? {}) as AttributionOptions);
  }) as (...args: never[]) => unknown,
) as unknown as AttributionFn;

// ---------------------------------------------------------------------------
// 7. Two-Sample Proportion & Continuous Welch A/B Test (`abTest`)
// ---------------------------------------------------------------------------

/**
 * Two-sample A/B experiment statistics using pure core `sqrt()` and `erfc()` (zero `fn.*` escape hatches):
 * - Conversion mode (`converted`, default `"converted"`): proportion z-test emitting `n`, `conversions`, `rate`,
 *   `control_rate`, `lift`, `relative_lift`, `se`, `z_score`, two-sided `p_value = erfc(|z| / sqrt(2))`,
 *   `ci_low`, `ci_high`, and `significant`.
 * - Continuous mode (`metric`): Welch's two-sample t-test emitting `n`, `mean`, `variance`, `control_mean`,
 *   `lift`, `relative_lift`, `se`, `z_score`, `p_value`, `ci_low`, `ci_high`, and `significant`.
 *
 * Tags all statistical outputs via `withRoles()` (`ratio` / `nonAdditive`) so `rollup()` never averages rates or p-values.
 */
export const abTest: {
  <
    F extends FrameLike,
    const Variant extends string = "variant",
    const By extends string | readonly string[] | undefined = undefined,
    const Metric extends string = string,
  >(
    frame: F,
    opts: AbTestOptions<Variant, By, Metric> & { readonly metric: Metric },
  ): SameFrame<F, AbTestSchema<SchemaOfFrame<F>, Variant, By, Metric>>;
  <
    F extends FrameLike,
    const Variant extends string = "variant",
    const By extends string | readonly string[] | undefined = undefined,
  >(
    frame: F,
    opts?: AbTestOptions<Variant, By, undefined> & { readonly metric?: undefined },
  ): SameFrame<F, AbTestSchema<SchemaOfFrame<F>, Variant, By, undefined>>;
  <F extends FrameLike>(frame: F, opts?: AbTestOptions): SameFrame<F, DynamicSchema>;
  <
    S extends Schema = DynamicSchema,
    const Variant extends string = "variant",
    const By extends string | readonly string[] | undefined = undefined,
    const Metric extends string = string,
  >(
    opts: AbTestOptions<Variant, By, Metric> & { readonly metric: Metric },
  ): FrameFn<S, AbTestSchema<S, Variant, By, Metric>>;
  <
    S extends Schema = DynamicSchema,
    const Variant extends string = "variant",
    const By extends string | readonly string[] | undefined = undefined,
  >(
    opts?: AbTestOptions<Variant, By, undefined> & { readonly metric?: undefined },
  ): FrameFn<S, AbTestSchema<S, Variant, By, undefined>>;
  <S extends Schema = DynamicSchema>(opts?: AbTestOptions): FrameFn<S, DynamicSchema>;
} = /* @__PURE__ */ dualFrame(
  "analytics.abTest",
  "variant control converted metric by alpha",
  <
    S extends Schema = DynamicSchema,
    const Variant extends string = "variant",
    const By extends string | readonly string[] | undefined = undefined,
    const Metric extends string | undefined = undefined,
  >(
    opts: AbTestOptions<Variant, By, Metric> = {},
  ): FrameFn<S, AbTestSchema<S, Variant, By, Metric>> => {
    const variantCol = ident(opts.variant ?? "variant");
    const controlLabel = opts.control ?? "control";
    if (typeof controlLabel !== "string" || controlLabel.length === 0) {
      fail("E-TYPE", `analytics.abTest({ control }) must be a non-empty string, got ${String(controlLabel)}.`);
    }
    if (opts.converted !== undefined && opts.metric !== undefined) {
      fail("E-TYPE", "analytics.abTest() cannot specify both `converted` and `metric`; choose either proportion or continuous mode.");
    }
    const isContinuous = opts.metric !== undefined;
    const outcomeCol = ident(isContinuous ? opts.metric! : (opts.converted ?? "converted"));
    const byCols = dedupe(strListOf(opts.by, "analytics.abTest", "by"));
    const alpha = opts.alpha ?? 0.05;
    if (typeof alpha !== "number" || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
      fail("E-TYPE", `analytics.abTest({ alpha }) must be a finite number strictly between 0 and 1, got ${String(alpha)}.`);
    }
    const zCrit = normalQuantile(1 - alpha / 2);

    return ((frame: Frame<S>) => {
      requireFrame(frame, "analytics.abTest");
      requireCol(frame, variantCol, { caller: "analytics.abTest", label: "variant" });
      const outcomeInfo = requireCol(frame, outcomeCol, {
        ...(isContinuous ? { numeric: true } : {}),
        caller: "analytics.abTest",
        label: isContinuous ? "metric" : "converted",
      });
      if (!isContinuous && outcomeInfo && outcomeInfo.rt.kind !== "bool" && outcomeInfo.rt.kind !== "int" && outcomeInfo.rt.kind !== "float" && outcomeInfo.rt.kind !== "decimal" && outcomeInfo.rt.kind !== "any") {
        fail(
          "E-TYPE",
          `analytics.abTest({ converted: ${JSON.stringify(outcomeCol)} }) requires a Bool or numeric 0/1 column, got ${outcomeInfo.rt.text || outcomeInfo.rt.kind}.`,
        );
      }
      for (const c of byCols) requireCol(frame, c, { caller: "analytics.abTest", label: "by" });

      const groupKeys = [...byCols, variantCol];
      const overScope = byCols.length > 0 ? { by: byCols } : undefined;
      const broadcast = (expr: Expr<TFloat, boolean>): Expr<TFloat, true> =>
        (overScope ? expr.max().over(overScope as never) : expr.max().over()) as unknown as Expr<TFloat, true>;

      const sCtrlN = "__ana_ctrl_n";

      if (!isContinuous) {
        const isBoolOutcome = outcomeInfo?.rt.kind === "bool";
        const perVariant = (frame as Frame<S>)
          .untyped()
          .groupBy(groupKeys)
          .agg((r) => {
            const col = r[outcomeCol]!;
            if (isBoolOutcome) {
              return {
                n: col.count(),
                conversions: count().where(col as unknown as Expr<TBool, boolean>),
              };
            }
            const clean = col.cast(t.Float64).finiteOrNull();
            return {
              n: clean.count(),
              conversions: count().where(clean.gt(0)),
            };
          })
          .assign((r) => {
            const nF = r["n"]!.cast(t.Float64);
            const cF = r["conversions"]!.cast(t.Float64);
            return {
              rate: when([[nF.gt(0), cF.div(nF)]], lit(0, t.Float64)),
            };
          });

        const sCtrlConv = "__ana_ctrl_conv";
        const withCtrl = perVariant.assign((r) => {
          const isCtrl = r[variantCol]!.cast(t.String).eq(controlLabel).fillNull(false);
          return {
            control_rate: broadcast(when([[isCtrl, r["rate"]!.cast(t.Float64)]], null) as unknown as Expr<TFloat, boolean>),
            [sCtrlN]: broadcast(when([[isCtrl, r["n"]!.cast(t.Float64)]], null) as unknown as Expr<TFloat, boolean>),
            [sCtrlConv]: broadcast(when([[isCtrl, r["conversions"]!.cast(t.Float64)]], null) as unknown as Expr<TFloat, boolean>),
          };
        });

        const withStats = withCtrl
          .assign((r) => {
            const pt = r["rate"]!.cast(t.Float64);
            const pc = r["control_rate"]!.cast(t.Float64);
            const nt = r["n"]!.cast(t.Float64);
            const nc = r[sCtrlN]!.cast(t.Float64);
            const ct = r["conversions"]!.cast(t.Float64);
            const cc = r[sCtrlConv]!.cast(t.Float64);
            const hasBoth = nt.gt(0).and(nc.gt(0)).and(pc.notNull());
            const safeNt = when([[nt.gt(0), nt]], lit(1, t.Float64));
            const safeNc = when([[nc.gt(0), nc]], lit(1, t.Float64));
            const varTerm = pt
              .mul(lit(1, t.Float64).sub(pt))
              .div(safeNt)
              .add(pc.mul(lit(1, t.Float64).sub(pc)).div(safeNc));
            const safeVar = when([[varTerm.ge(0), varTerm]], lit(0, t.Float64));
            const se = when([[hasBoth, safeVar.sqrt()]], null);
            const lift = when([[hasBoth, pt.sub(pc)]], null);
            const safePc = when([[pc.ne(0), pc]], lit(1, t.Float64));
            const relativeLift = when([[hasBoth.and(pc.ne(0)), pt.sub(pc).div(safePc)]], null);

            const totalN = nt.add(nc);
            const safeTotalN = when([[totalN.gt(0), totalN]], lit(1, t.Float64));
            const pPool = ct.add(cc).div(safeTotalN);
            const poolVarTerm = pPool
              .mul(lit(1, t.Float64).sub(pPool))
              .mul(lit(1, t.Float64).div(safeNt).add(lit(1, t.Float64).div(safeNc)));
            const safePoolVar = when([[poolVarTerm.ge(0), poolVarTerm]], lit(0, t.Float64));
            const sePool = when([[hasBoth, safePoolVar.sqrt()]], null);
            const safeSePool = when([[sePool.gt(0), sePool]], lit(1, t.Float64));
            const zScore = when(
              [
                [hasBoth.and(sePool.gt(0)), lift.div(safeSePool)],
                [hasBoth.and(lift.eq(0)), lit(0, t.Float64)],
              ],
              null,
            );
            return {
              lift,
              relative_lift: relativeLift,
              se,
              z_score: zScore,
            };
          })
          .assign((r) => {
            const z = r["z_score"]!.cast(t.Float64);
            const absZ = z.abs();
            const pValue = when([[z.notNull(), absZ.mul(INV_SQRT_2).erfc()]], null);
            const lift = r["lift"]!.cast(t.Float64);
            const se = r["se"]!.cast(t.Float64);
            const halfWidth = se.mul(zCrit);
            const ciLow = when([[lift.notNull().and(se.notNull()), lift.sub(halfWidth)]], null);
            const ciHigh = when([[lift.notNull().and(se.notNull()), lift.add(halfWidth)]], null);
            const isNotCtrl = r[variantCol]!.isNull().or(r[variantCol]!.cast(t.String).ne(controlLabel));
            const significant = pValue.notNull().and(pValue.lt(alpha)).and(isNotCtrl).fillNull(false);
            return {
              p_value: pValue,
              ci_low: ciLow,
              ci_high: ciHigh,
              significant,
            };
          })
          .drop(sCtrlN, sCtrlConv);

        const roleMeasures: readonly (readonly [string, Measure])[] = Object.freeze([
          Object.freeze(["n", Object.freeze({ kind: "additive" as const })] as const),
          Object.freeze(["conversions", Object.freeze({ kind: "additive" as const })] as const),
          Object.freeze(["rate", Object.freeze({ kind: "ratio" as const, numerator: "conversions", denominator: "n" })] as const),
          Object.freeze(["control_rate", Object.freeze({ kind: "nonAdditive" as const, reason: "Control conversion rate cannot be summed or averaged across variants." })] as const),
          Object.freeze(["lift", Object.freeze({ kind: "nonAdditive" as const, reason: "A/B conversion lift cannot be summed or averaged across groups." })] as const),
          Object.freeze(["relative_lift", Object.freeze({ kind: "nonAdditive" as const, reason: "A/B relative lift cannot be summed or averaged across groups." })] as const),
          Object.freeze(["se", Object.freeze({ kind: "nonAdditive" as const, reason: "Standard error cannot be summed or averaged across groups." })] as const),
          Object.freeze(["z_score", Object.freeze({ kind: "nonAdditive" as const, reason: "Test z-score cannot be summed or averaged across groups." })] as const),
          Object.freeze(["p_value", Object.freeze({ kind: "nonAdditive" as const, reason: "Hypothesis test p-value cannot be summed or averaged across groups." })] as const),
          Object.freeze(["ci_low", Object.freeze({ kind: "nonAdditive" as const, reason: "Confidence interval bound cannot be summed or averaged across groups." })] as const),
          Object.freeze(["ci_high", Object.freeze({ kind: "nonAdditive" as const, reason: "Confidence interval bound cannot be summed or averaged across groups." })] as const),
        ]);

        return sortByAsc(withOptionalRoles(withStats, { measures: roleMeasures }), groupKeys) as unknown as Frame<
          AbTestSchema<S, Variant, By, Metric>
        >;
      }

      // Continuous metric Welch's two-sample t-test
      const sCtrlVar = "__ana_ctrl_var";
      const sDf = "__ana_df";
      const z1 = zCrit;
      const z2 = z1 * z1;
      const z3 = z2 * z1;
      const z5 = z3 * z2;
      const z7 = z5 * z2;
      const z9 = z7 * z2;
      const z11 = z9 * z2;
      const g1 = (z3 + z1) / 4;
      const g2 = (5 * z5 + 16 * z3 + 3 * z1) / 96;
      const g3 = (3 * z7 + 19 * z5 + 17 * z3 - 15 * z1) / 384;
      const g4 = (79 * z9 + 776 * z7 + 1482 * z5 - 1920 * z3 - 945 * z1) / 92160;
      const g5 = (27 * z11 + 339 * z9 + 930 * z7 - 1782 * z5 - 765 * z3 + 17955 * z1) / 368640;
      const df1Crit = 1 / Math.tan((Math.PI * alpha) / 2);

      const obsInput = retractNonAdditiveMeasure((frame as Frame<S>).untyped(), outcomeCol);

      const perVariant = obsInput.groupBy(groupKeys).agg((r) => {
        const x = r[outcomeCol]!.cast(t.Float64).finiteOrNull();
        return {
          n: x.count(),
          mean: x.mean(),
          variance: x.var({ ddof: 1 }),
        };
      });

      const withCtrl = perVariant.assign((r) => {
        const isCtrl = r[variantCol]!.cast(t.String).eq(controlLabel).fillNull(false);
        return {
          control_mean: broadcast(when([[isCtrl, r["mean"]!.cast(t.Float64)]], null) as unknown as Expr<TFloat, boolean>),
          [sCtrlN]: broadcast(when([[isCtrl, r["n"]!.cast(t.Float64)]], null) as unknown as Expr<TFloat, boolean>),
          [sCtrlVar]: broadcast(when([[isCtrl, r["variance"]!.cast(t.Float64)]], null) as unknown as Expr<TFloat, boolean>),
        };
      });

      const withStats = withCtrl
        .assign((r) => {
          const mt = r["mean"]!.cast(t.Float64);
          const mc = r["control_mean"]!.cast(t.Float64);
          const vt = r["variance"]!.cast(t.Float64);
          const vc = r[sCtrlVar]!.cast(t.Float64);
          const nt = r["n"]!.cast(t.Float64);
          const nc = r[sCtrlN]!.cast(t.Float64);
          const hasMeans = nt.gt(0).and(nc.gt(0)).and(mt.notNull()).and(mc.notNull());
          const hasVars = nt.ge(2).and(nc.ge(2)).and(vt.notNull()).and(vc.notNull());
          const safeNt = when([[nt.gt(0), nt]], lit(1, t.Float64));
          const safeNc = when([[nc.gt(0), nc]], lit(1, t.Float64));
          const st = vt.div(safeNt);
          const sc = vc.div(safeNc);
          const varTerm = st.add(sc);
          const safeVar = when([[varTerm.ge(0), varTerm]], lit(0, t.Float64));
          const se = when([[hasVars, safeVar.sqrt()]], null);
          const safeNtM1 = when([[nt.gt(1), nt.sub(1)]], lit(1, t.Float64));
          const safeNcM1 = when([[nc.gt(1), nc.sub(1)]], lit(1, t.Float64));
          const dfDen = st.mul(st).div(safeNtM1).add(sc.mul(sc).div(safeNcM1));
          const safeDfDen = when([[dfDen.gt(0), dfDen]], lit(1, t.Float64));
          const df = when(
            [
              [hasVars.and(dfDen.gt(0)), varTerm.mul(varTerm).div(safeDfDen)],
              [hasVars, nt.add(nc).sub(2)],
            ],
            null,
          );
          const lift = when([[hasMeans, mt.sub(mc)]], null);
          const safeMc = when([[mc.ne(0), mc]], lit(1, t.Float64));
          const relativeLift = when([[hasMeans.and(mc.ne(0)), mt.sub(mc).div(safeMc)]], null);
          const safeSe = when([[se.gt(0), se]], lit(1, t.Float64));
          const zScore = when(
            [
              [hasVars.and(se.gt(0)), lift.div(safeSe)],
              [hasVars.and(lift.eq(0)), lit(0, t.Float64)],
            ],
            null,
          );
          return {
            lift,
            relative_lift: relativeLift,
            se,
            z_score: zScore,
            [sDf]: df,
          };
        })
        .assign((r) => {
          const z = r["z_score"]!.cast(t.Float64);
          const absZ = z.abs();
          const df = r[sDf]!.cast(t.Float64);
          const hasDf = z.notNull().and(df.notNull()).and(df.ge(1));
          const safeDf = when([[df.ge(1), df]], lit(1, t.Float64));
          const invDf = lit(1, t.Float64).div(safeDf);
          const cfCrit = invDf
            .mul(g5)
            .add(g4)
            .mul(invDf)
            .add(g3)
            .mul(invDf)
            .add(g2)
            .mul(invDf)
            .add(g1)
            .mul(invDf)
            .add(z1);
          const tCrit = when([[df.le(1), lit(df1Crit, t.Float64)]], cfCrit);
          const u = lit(1, t.Float64).add(absZ.mul(absZ).div(safeDf)).ln();
          const w = safeDf.mul(u).sqrt();
          const factor = safeDf
            .mul(8)
            .add(1)
            .div(safeDf.mul(8).add(3))
            .add(w.mul(w).sub(3).div(safeDf.mul(safeDf).mul(48)));
          const pValue = when([[hasDf, w.mul(factor).mul(INV_SQRT_2).erfc()]], null);
          const lift = r["lift"]!.cast(t.Float64);
          const se = r["se"]!.cast(t.Float64);
          const halfWidth = se.mul(tCrit);
          const ciLow = when([[lift.notNull().and(se.notNull()).and(hasDf), lift.sub(halfWidth)]], null);
          const ciHigh = when([[lift.notNull().and(se.notNull()).and(hasDf), lift.add(halfWidth)]], null);
          const isNotCtrl = r[variantCol]!.isNull().or(r[variantCol]!.cast(t.String).ne(controlLabel));
          const significant = ciLow
            .notNull()
            .and(ciHigh.notNull())
            .and(ciLow.gt(0).or(ciHigh.lt(0)))
            .and(isNotCtrl)
            .fillNull(false);
          return {
            p_value: pValue,
            ci_low: ciLow,
            ci_high: ciHigh,
            significant,
          };
        })
        .drop(sCtrlN, sCtrlVar, sDf);

      const roleMeasures: readonly (readonly [string, Measure])[] = Object.freeze([
        Object.freeze(["n", Object.freeze({ kind: "additive" as const })] as const),
        Object.freeze(["mean", Object.freeze({ kind: "nonAdditive" as const, reason: "Sample mean cannot be summed or averaged across unequal groups." })] as const),
        Object.freeze(["variance", Object.freeze({ kind: "nonAdditive" as const, reason: "Sample variance cannot be summed or averaged across groups." })] as const),
        Object.freeze(["control_mean", Object.freeze({ kind: "nonAdditive" as const, reason: "Control sample mean cannot be summed or averaged across variants." })] as const),
        Object.freeze(["lift", Object.freeze({ kind: "nonAdditive" as const, reason: "A/B lift cannot be summed or averaged across groups." })] as const),
        Object.freeze(["relative_lift", Object.freeze({ kind: "nonAdditive" as const, reason: "A/B relative lift cannot be summed or averaged across groups." })] as const),
        Object.freeze(["se", Object.freeze({ kind: "nonAdditive" as const, reason: "Standard error cannot be summed or averaged across groups." })] as const),
        Object.freeze(["z_score", Object.freeze({ kind: "nonAdditive" as const, reason: "Test z-score cannot be summed or averaged across groups." })] as const),
        Object.freeze(["p_value", Object.freeze({ kind: "nonAdditive" as const, reason: "Hypothesis test p-value cannot be summed or averaged across groups." })] as const),
        Object.freeze(["ci_low", Object.freeze({ kind: "nonAdditive" as const, reason: "Confidence interval bound cannot be summed or averaged across groups." })] as const),
        Object.freeze(["ci_high", Object.freeze({ kind: "nonAdditive" as const, reason: "Confidence interval bound cannot be summed or averaged across groups." })] as const),
      ]);

      return sortByAsc(withOptionalRoles(withStats, { measures: roleMeasures }), groupKeys);
    }) as unknown as FrameFn<S, AbTestSchema<S, Variant, By, Metric>>;
  },
);

// ---------------------------------------------------------------------------
// Namespace Export
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 8. Ordered User Paths & Cumulative Cohort LTV (ADR 0240)
// ---------------------------------------------------------------------------

const COHORT_UNIT_MAP = /* @__PURE__ */ Object.freeze({
  day: { every: "1d" as DurationInput, stepSeconds: 86_400, calMonths: 0 },
  week: { every: "1w" as DurationInput, stepSeconds: 604_800, calMonths: 0 },
  month: { every: "1mo" as DurationInput, stepSeconds: 0, calMonths: 1 },
});

/**
 * Top-N ordered multi-step event transition sequences (`"step_1 -> step_2 -> ..."`) per entity/session.
 * Uses deterministic `rowNumber()` + `shift(-k)` lead steps (zero `groupArray` ordering ambiguity, safe-mode IR).
 */
export const userPaths: {
  <F extends FrameLike>(frame: F, opts?: UserPathsOptions): SameFrame<F, UserPathsSchema>;
  <S extends Schema = DynamicSchema>(opts?: UserPathsOptions): FrameFn<S, UserPathsSchema>;
} = /* @__PURE__ */ dualFrame(
  "analytics.userPaths",
  "entity on time event tieBreak maxSteps topN separator minCount",
  <S extends Schema = DynamicSchema>(opts: UserPathsOptions = {}): FrameFn<S, UserPathsSchema> => {
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "analytics.userPaths", "time");
    const eventCol = ident(opts.event ?? "event");
    const tieBreakCol = opts.tieBreak !== undefined ? ident(opts.tieBreak) : undefined;
    const maxSteps = opts.maxSteps ?? 3;
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 2 || maxSteps > 10) {
      fail("E-TYPE", `analytics.userPaths({ maxSteps }) must be an integer in [2, 10], got ${String(maxSteps)}.`);
    }
    const topN = opts.topN ?? 20;
    if (!Number.isSafeInteger(topN) || topN < 1) {
      fail("E-TYPE", `analytics.userPaths({ topN }) must be a positive integer, got ${String(topN)}.`);
    }
    const minCount = opts.minCount ?? 1;
    if (!Number.isSafeInteger(minCount) || minCount < 1) {
      fail("E-TYPE", `analytics.userPaths({ minCount }) must be a positive integer, got ${String(minCount)}.`);
    }
    const sep = opts.separator ?? " -> ";
    if (typeof sep !== "string" || sep.length === 0) {
      fail("E-TYPE", "analytics.userPaths({ separator }) must be a non-empty string.");
    }

    return ((frame: Frame<S>) => {
      requireFrame(frame, "analytics.userPaths");
      const entityCol = resolveSingleEntityCol(frame, opts.entity, "user_id");
      const timeCol = resolveTimeCol(frame, explicitTime, "ts");
      requireCol(frame, entityCol, { caller: "analytics.userPaths", label: "entity" });
      requireCol(frame, timeCol, { caller: "analytics.userPaths", label: "time" });
      requireCol(frame, eventCol, { caller: "analytics.userPaths", label: "event" });
      const curRoles = safeRoles(frame);
      const effectiveTieBreak = tieBreakCol ?? curRoles?.roles.tieBreakSeq;
      if (effectiveTieBreak !== undefined) requireCol(frame, effectiveTieBreak, { caller: "analytics.userPaths", label: "tieBreak" });

      const alreadyUniqueOrdered =
        curRoles?.roles.uniqueOrder === true &&
        curRoles.roles.eventTime === timeCol &&
        curRoles.roles.entityKeys !== undefined &&
        curRoles.roles.entityKeys.length === 1 &&
        curRoles.roles.entityKeys[0] === entityCol;

      let base = (frame as Frame<S>).untyped().filter((r) => r[timeCol]!.notNull());
      let orderBy: ReturnType<typeof asc>[];
      if (alreadyUniqueOrdered) {
        orderBy =
          effectiveTieBreak !== undefined && effectiveTieBreak !== timeCol
            ? [asc(timeCol), asc(effectiveTieBreak)]
            : [asc(timeCol)];
      } else {
        const distinctCols = dedupe([
          entityCol,
          timeCol,
          ...(effectiveTieBreak !== undefined ? [effectiveTieBreak] : []),
          eventCol,
        ]);
        base = base.select(...distinctCols).distinct();
        const orderCols = dedupe([
          timeCol,
          ...(effectiveTieBreak !== undefined ? [effectiveTieBreak] : []),
          eventCol,
        ]);
        orderBy = orderCols.map((c) => asc(c));
      }
      const win = { by: [entityCol], orderBy };
      const staged = base
        .assign((r) => {
          const ev = r[eventCol]!.cast(t.String);
          const present = lit(1, t.UInt8);
          const rec: Record<string, C.RowValue> = {
            __up_rn: rowNumber(win),
            __up_s0: ev.fillNull("<null>"),
          };
          for (let k = 1; k < maxSteps; k++) {
            rec[`__up_s${k}`] = ev.shift(-k, win);
            rec[`__up_h${k}`] = present.shift(-k, win);
          }
          return rec;
        })
        .filter((r) => r["__up_rn"]!.eq(1))
        .assign((r) => {
          let pathExpr = r["__up_s0"]!.cast(t.String);
          for (let k = 1; k < maxSteps; k++) {
            const sk = r[`__up_s${k}`]!.cast(t.String).fillNull("<null>");
            const hk = r[`__up_h${k}`]!;
            pathExpr = when(
              [[hk.notNull(), pathExpr.str.concat(sep, sk)]],
              pathExpr,
            );
          }
          return { path: pathExpr };
        })
        .groupBy("path")
        .agg(() => ({ entity_count: count() }))
        .assign((r) => {
          const cnt = r["entity_count"]!.cast(t.Float64);
          const total = cnt.sum().over();
          return { share: when([[total.gt(0), cnt.div(total)]], lit(0, t.Float64)) };
        })
        .filter((r) => r["entity_count"]!.ge(minCount));

      const roled = withOptionalRoles(staged, {
        measures: Object.freeze([
          Object.freeze(["entity_count", Object.freeze({ kind: "additive" as const })] as const),
          Object.freeze(["share", Object.freeze({ kind: "nonAdditive" as const, reason: "Path share cannot be summed without care across overlapping filters." })] as const),
        ]),
      });
      return sortBySpecs(roled, [desc("entity_count"), asc("path")]).limit(topN) as unknown as Frame<UserPathsSchema>;
    }) as unknown as FrameFn<S, UserPathsSchema>;
  },
);

/**
 * Cumulative revenue/value LTV per acquired cohort across age buckets `0..maxAge`.
 * Tags `period_value` additive and `cohort_size`, `active_entities`, `cumulative_value`, and `ltv` non-additive.
 */
export const cohortLtv: {
  <F extends FrameLike, const By extends string | readonly string[] | undefined = undefined>(
    frame: F,
    opts?: CohortLtvOptions<By>,
  ): SameFrame<F, CohortLtvSchema<SchemaOfFrame<F>, By>>;
  <S extends Schema = DynamicSchema, const By extends string | readonly string[] | undefined = undefined>(
    opts?: CohortLtvOptions<By>,
  ): FrameFn<S, CohortLtvSchema<S, By>>;
} = /* @__PURE__ */ dualFrame(
  "analytics.cohortLtv",
  "entity on time value cohortTime unit maxAge by tz",
  <S extends Schema = DynamicSchema, const By extends string | readonly string[] | undefined = undefined>(
    opts: CohortLtvOptions<By> = {},
  ): FrameFn<S, CohortLtvSchema<S, By>> => {
    const explicitTime = resolveTimeAlias(opts.on, opts.time, "analytics.cohortLtv", "time");
    const valueCol = ident(opts.value ?? "revenue");
    const explicitCohortTime = opts.cohortTime !== undefined ? ident(opts.cohortTime) : undefined;
    const unit = opts.unit ?? "month";
    if (!(unit in COHORT_UNIT_MAP)) {
      fail("E-TYPE", `analytics.cohortLtv({ unit }) must be "day", "week", or "month", got ${JSON.stringify(unit)}.`);
    }
    const maxAge = opts.maxAge ?? 12;
    if (!Number.isSafeInteger(maxAge) || maxAge < 0 || maxAge > 120) {
      fail("E-TYPE", `analytics.cohortLtv({ maxAge }) must be an integer in [0, 120], got ${String(maxAge)}.`);
    }
    const byCols = dedupe(strListOf(opts.by, "analytics.cohortLtv", "by"));
    const tz = requireTz(opts.tz, "analytics.cohortLtv");
    const cfg = COHORT_UNIT_MAP[unit];
    const dur = duration(cfg.every);

    return ((frame: Frame<S>) => {
      requireFrame(frame, "analytics.cohortLtv");
      const entityCol = resolveSingleEntityCol(frame, opts.entity, "user_id");
      const timeCol = resolveTimeCol(frame, explicitTime, "ts");
      requireCol(frame, entityCol, { caller: "analytics.cohortLtv", label: "entity" });
      const timeRt = requireTemporalCol(frame, timeCol, "analytics.cohortLtv", "time");
      requireCol(frame, valueCol, { numeric: true, caller: "analytics.cohortLtv", label: "value" });
      for (const c of byCols) requireCol(frame, c, { caller: "analytics.cohortLtv", label: "by" });
      const cohortTimeRt = explicitCohortTime !== undefined
        ? requireTemporalCol(frame, explicitCohortTime, "analytics.cohortLtv", "cohortTime")
        : timeRt;

      const base = retractNonAdditiveMeasure((frame as Frame<S>).untyped(), valueCol);
      const bucketKey = "__cltv_bucket";
      const staged = base.assign((r) => ({
        [bucketKey]: retentionBucketExpr(r[timeCol]!, cfg.every, dur, timeRt, tz, "monday"),
      }));

      const entityByKeys = dedupe([entityCol, ...byCols]);
      const cohortSource = explicitCohortTime !== undefined
        ? base
            .select((r) => {
              const rec: Record<string, C.RowValue> = {};
              for (const k of entityByKeys) rec[k] = r[k]!;
              rec["cohort"] = retentionBucketExpr(r[explicitCohortTime]!, cfg.every, dur, cohortTimeRt, tz, "monday");
              return rec;
            })
            .groupBy(entityByKeys)
            .agg((r) => ({ cohort: r["cohort"]!.min() }))
        : staged
            .groupBy(entityByKeys)
            .agg((r) => ({ cohort: r[bucketKey]!.min() }));

      const cohortGroupKeys = dedupe([...byCols, "cohort"]);
      const cohortSizes = cohortSource
        .groupBy(cohortGroupKeys)
        .agg((r) => ({ cohort_size: r[entityCol]!.nunique().cast(t.Float64) }));

      const joinKeys = entityByKeys;
      const withAge = staged
        .leftJoin(cohortSource, { on: joinKeys, nullsEqual: true })
        .assign((r) => ({
          age: cfg.calMonths > 0
            ? calendarOffsetExpr(r[bucketKey]!, r["cohort"]!, cfg.calMonths, timeRt, tz).cast(t.Float64)
            : elapsedSecondsExpr(r[bucketKey]!, r["cohort"]!, timeRt).div(cfg.stepSeconds).round(0).cast(t.Float64),
        }))
        .filter((r) => r["age"]!.ge(0).and(r["age"]!.le(maxAge)));

      const groupKeys = dedupe([...byCols, "cohort", "age"]);
      const byAge = withAge
        .groupBy(groupKeys)
        .agg((r) => ({
          active_entities: r[entityCol]!.nunique(),
          period_value: r[valueCol]!.cast(t.Float64).sum(),
        }))
        .leftJoin(cohortSizes, { on: cohortGroupKeys, nullsEqual: true });

      const win = { by: cohortGroupKeys, orderBy: [asc("age")] };
      const out = byAge.assign((r) => {
        const cumVal = r["period_value"]!.cast(t.Float64).sum().cum(win);
        const sz = r["cohort_size"]!.cast(t.Float64);
        return {
          cumulative_value: cumVal,
          ltv: when([[sz.notNull().and(sz.gt(0)), cumVal.div(sz)]], lit(0, t.Float64)),
        };
      });

      const roled = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze(["period_value", Object.freeze({ kind: "additive" as const })] as const),
          Object.freeze(["cohort_size", Object.freeze({ kind: "nonAdditive" as const, reason: "Cohort size repeats on every age row and cannot be summed across ages." })] as const),
          Object.freeze(["active_entities", Object.freeze({ kind: "nonAdditive" as const, reason: "Active entities across age buckets overlap and cannot be summed." })] as const),
          Object.freeze(["cumulative_value", Object.freeze({ kind: "nonAdditive" as const, reason: "Cumulative snapshot values cannot be summed across age buckets." })] as const),
          Object.freeze(["ltv", Object.freeze({ kind: "nonAdditive" as const, reason: "Cohort LTV cannot be summed or re-averaged across cohorts." })] as const),
        ]),
      });
      return sortByAsc(roled, groupKeys) as unknown as Frame<CohortLtvSchema<S, By>>;
    }) as unknown as FrameFn<S, CohortLtvSchema<S, By>>;
  },
);

/** Product, web & event analytics pack (`@chdf/chdf/packs/analytics`). */
export const analytics: AnalyticsNamespace = /* @__PURE__ */ Object.freeze({
  eventRoles,
  funnel,
  retention,
  sessionize,
  dauMau,
  attribution,
  abTest,
  userPaths,
  cohortLtv,
});
