// chdf/packs/ts: time-series pack built strictly on the public chdf contract (§3.2, §5.6; P2 #237).
//
// Pure, zero runtime dependencies, zero prototype patching, zero custom IR nodes.
// Every function expands to core chdf plan nodes through `.pipe()`, `.untyped()`, `.typed<Out>()`,
// `count()`, and `build.*`, deriving exact output schemas from core's schema helpers.

import {
  build,
  ChdfError,
  count,
  type AsSchema,
  type ColType,
  type CountCol,
  type DurationInput,
  type FixedDurationInput,
  type FloatCol,
  type Frame,
  type FrameFn,
  type MeanCol,
  type NumericKey,
  type OrderSpec,
  type PreserveCol,
  type Schema,
  type Simplify,
  type SumCol,
  type TemporalKey,
  type TFloat,
} from "../index.ts";

export type ResampleFill =
  | "none"
  | "locf"
  | "zero"
  | "linear"
  | { readonly policy: "locf" | "linear"; readonly stalenessCap: FixedDurationInput };

const asList = (v: string | readonly string[] | undefined): readonly string[] | undefined =>
  v === undefined ? undefined : Array.isArray(v) ? v : [v as string];

function requireKey(name: unknown, what: string): string {
  if (typeof name !== "string" || !name.length) {
    throw new ChdfError("E-TYPE", `${what} requires a column name.`);
  }
  return build.ident(name);
}

// ---- ts.ohlcv ---------------------------------------------------------------

export interface OhlcvOptions<
  S extends Schema,
  T extends TemporalKey<S>,
  P extends NumericKey<S>,
  Q extends NumericKey<S> = never,
  B extends keyof S & string = never,
> {
  readonly on: T;
  readonly every: DurationInput;
  readonly price: P;
  readonly size?: Q;
  readonly by?: B | readonly B[];
  readonly orderBy?: OrderSpec;
  readonly tz?: string;
  readonly label?: "left" | "right";
  readonly fill?: ResampleFill;
}

export type OhlcvSchema<
  S extends Schema,
  T extends TemporalKey<S>,
  P extends NumericKey<S>,
  Q extends NumericKey<S> = never,
  B extends keyof S & string = never,
> = AsSchema<
  Simplify<
    Pick<S, T | B> & {
      readonly open: PreserveCol<S, P, true>;
      readonly high: PreserveCol<S, P, true>;
      readonly low: PreserveCol<S, P, true>;
      readonly close: PreserveCol<S, P, true>;
    } & ([Q] extends [never]
        ? {}
        : {
            readonly volume: SumCol<S, Q>;
            readonly vwap: MeanCol<S, P>;
          }) & {
        readonly count: CountCol;
      }
  >
>;

/**
 * OHLCV (open, high, low, close, optional volume & vwap, count) bar aggregation over a time column (§5.6).
 * Expands to core `resample().agg()` with exact `PreserveCol` / `SumCol` / `MeanCol` / `CountCol` output typing.
 */
export function ohlcv<
  S extends Schema,
  const T extends TemporalKey<S>,
  const P extends NumericKey<S>,
  const Q extends NumericKey<S> = never,
  const B extends keyof S & string = never,
>(options: OhlcvOptions<S, T, P, Q, B>): FrameFn<S, OhlcvSchema<S, T, P, Q, B>> {
  const on = requireKey(options.on, "ts.ohlcv({ on })");
  const price = requireKey(options.price, "ts.ohlcv({ price })");
  const size = options.size === undefined ? undefined : requireKey(options.size, "ts.ohlcv({ size })");
  const by = asList(options.by as string | readonly string[] | undefined)?.map((k) => requireKey(k, "ts.ohlcv({ by })"));
  const ord = options.orderBy === undefined ? undefined : { orderBy: options.orderBy as never };

  return (frame) => {
    const resampled = frame.untyped().resample(options.every, {
      on,
      ...(by ? { by } : {}),
      ...(options.tz !== undefined ? { tz: options.tz } : {}),
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.fill !== undefined ? { fill: options.fill } : {}),
    });
    const out = resampled.agg((r) => {
      const p = r[price]!;
      const base: Record<string, unknown> = {
        open: ord ? p.first(ord) : p.first(),
        high: p.max(),
        low: p.min(),
        close: ord ? p.last(ord) : p.last(),
      };
      if (size !== undefined) {
        const q = r[size]!;
        base["volume"] = q.sum();
        base["vwap"] = p.wavg(q);
      }
      base["count"] = count();
      return base as never;
    });
    return out.typed<OhlcvSchema<S, T, P, Q, B>>();
  };
}

// ---- ts.rollingStats --------------------------------------------------------

export type RollingStatsOptions<
  S extends Schema,
  K extends NumericKey<S>,
  Prefix extends string = `${K}_`,
> = (
  | {
      readonly window: FixedDurationInput;
      readonly on?: TemporalKey<S>;
      readonly closed?: "right" | "both";
      readonly rows?: never;
      readonly orderBy?: never;
    }
  | {
      readonly rows: number;
      readonly orderBy?: OrderSpec;
      readonly window?: never;
      readonly on?: never;
      readonly closed?: never;
    }
) & {
  readonly value: K;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly minPeriods?: number;
  readonly prefix?: Prefix;
};

export type RollingStatsSchema<
  S extends Schema,
  K extends NumericKey<S>,
  Prefix extends string = `${K}_`,
> = AsSchema<{
  readonly [P in keyof S | `${Prefix}mean` | `${Prefix}std` | `${Prefix}min` | `${Prefix}max`]: P extends `${Prefix}mean`
    ? MeanCol<S, K>
    : P extends `${Prefix}std`
      ? FloatCol<S, K>
      : P extends `${Prefix}min` | `${Prefix}max`
        ? PreserveCol<S, K, true>
        : P extends keyof S
          ? S[P]
          : never;
}>;

/** Assign rolling mean, sample std, min, and max columns over either a fixed time window or a row window. */
export function rollingStats<
  S extends Schema,
  const K extends NumericKey<S>,
  const Prefix extends string = `${K}_`,
>(options: RollingStatsOptions<S, K, Prefix>): FrameFn<S, RollingStatsSchema<S, K, Prefix>> {
  const value = requireKey(options.value, "ts.rollingStats({ value })");
  const prefix = (options.prefix ?? `${value}_`) as string;
  const rollOpts: Record<string, unknown> = options.window !== undefined
    ? {
        window: options.window,
        ...(options.on !== undefined ? { on: options.on } : {}),
        ...(options.closed !== undefined ? { closed: options.closed } : {}),
      }
    : {
        rows: options.rows,
        ...(options.orderBy !== undefined ? { orderBy: options.orderBy } : {}),
      };
  if (options.by !== undefined) rollOpts["by"] = options.by;
  if (options.minPeriods !== undefined) rollOpts["minPeriods"] = options.minPeriods;

  return (frame) =>
    frame
      .untyped()
      .assign((r) => {
        const col = r[value]!;
        return {
          [`${prefix}mean`]: col.mean().roll(rollOpts as never),
          [`${prefix}std`]: col.std().roll(rollOpts as never),
          [`${prefix}min`]: col.min().roll(rollOpts as never),
          [`${prefix}max`]: col.max().roll(rollOpts as never),
        };
      })
      .typed<RollingStatsSchema<S, K, Prefix>>();
}

// ---- ts.returns -------------------------------------------------------------

export interface ReturnsOptions<
  S extends Schema,
  K extends NumericKey<S>,
  As extends string = `${K}_ret`,
  Kind extends "simple" | "diff" = "simple",
> {
  readonly value: K;
  readonly periods?: number;
  readonly kind?: Kind;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly as?: As;
}

export type ReturnsSchema<
  S extends Schema,
  K extends NumericKey<S>,
  As extends string = `${K}_ret`,
  Kind extends "simple" | "diff" = "simple",
> = AsSchema<Simplify<S & Record<As, Kind extends "diff" ? PreserveCol<S, K, true> : FloatCol<S, K>>>>;

/** Assign simple percentage returns (`pctChange`) or differences (`diff`) over a numeric series. */
export function returns<
  S extends Schema,
  const K extends NumericKey<S>,
  const As extends string = `${K}_ret`,
  const Kind extends "simple" | "diff" = "simple",
>(options: ReturnsOptions<S, K, As, Kind>): FrameFn<S, ReturnsSchema<S, K, As, Kind>> {
  const value = requireKey(options.value, "ts.returns({ value })");
  const as = requireKey(options.as ?? `${value}_ret`, "ts.returns({ as })");
  const periods = options.periods ?? 1;
  const kind = options.kind ?? "simple";
  const shiftOpts: Record<string, unknown> = {};
  if (options.by !== undefined) shiftOpts["by"] = options.by;
  if (options.orderBy !== undefined) shiftOpts["orderBy"] = options.orderBy;

  return (frame) =>
    frame
      .untyped()
      .assign((r) => ({
        [as]: kind === "diff" ? r[value]!.diff(periods, shiftOpts as never) : r[value]!.pctChange(periods, shiftOpts as never),
      }))
      .typed<ReturnsSchema<S, K, As, Kind>>();
}

// ---- ts.zscore --------------------------------------------------------------

export type ZScoreOptions<
  S extends Schema,
  K extends NumericKey<S>,
  As extends string = `${K}_zscore`,
> = (
  | {
      readonly window: FixedDurationInput;
      readonly on?: TemporalKey<S>;
      readonly closed?: "right" | "both";
      readonly rows?: never;
      readonly orderBy?: never;
    }
  | {
      readonly rows: number;
      readonly orderBy?: OrderSpec;
      readonly window?: never;
      readonly on?: never;
      readonly closed?: never;
    }
) & {
  readonly value: K;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly minPeriods?: number;
  readonly as?: As;
};

export type ZScoreSchema<
  S extends Schema,
  As extends string,
> = AsSchema<Simplify<S & Record<As, ColType<TFloat, true>>>>;

/** Assign rolling z-score `(x - mean(x)) / std(x)` over a fixed time window or a row window. */
export function zscore<
  S extends Schema,
  const K extends NumericKey<S>,
  const As extends string = `${K}_zscore`,
>(options: ZScoreOptions<S, K, As>): FrameFn<S, ZScoreSchema<S, As>> {
  const value = requireKey(options.value, "ts.zscore({ value })");
  const as = requireKey(options.as ?? `${value}_zscore`, "ts.zscore({ as })");
  const rollOpts: Record<string, unknown> = options.window !== undefined
    ? {
        window: options.window,
        ...(options.on !== undefined ? { on: options.on } : {}),
        ...(options.closed !== undefined ? { closed: options.closed } : {}),
      }
    : {
        rows: options.rows,
        ...(options.orderBy !== undefined ? { orderBy: options.orderBy } : {}),
      };
  if (options.by !== undefined) rollOpts["by"] = options.by;
  if (options.minPeriods !== undefined) rollOpts["minPeriods"] = options.minPeriods;

  return (frame) =>
    frame
      .untyped()
      .assign((r) => {
        const col = r[value]!;
        return {
          [as]: col.sub(col.mean().roll(rollOpts as never)).div(col.std().roll(rollOpts as never)),
        };
      })
      .typed<ZScoreSchema<S, As>>();
}

// ---- ts.vwap ----------------------------------------------------------------

export interface VwapOptions<
  S extends Schema,
  P extends NumericKey<S>,
  Q extends NumericKey<S>,
  As extends string = "vwap",
> {
  readonly price: P;
  readonly size: Q;
  readonly window?: FixedDurationInput;
  readonly on?: TemporalKey<S>;
  readonly closed?: "right" | "both";
  readonly rows?: number;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly minPeriods?: number;
  readonly as?: As;
}

export type VwapSchema<
  S extends Schema,
  P extends NumericKey<S>,
  As extends string = "vwap",
> = AsSchema<Simplify<S & Record<As, MeanCol<S, P>>>>;

/** Assign cumulative or rolling volume-weighted average price (`price.wavg(size)`). */
export function vwap<
  S extends Schema,
  const P extends NumericKey<S>,
  const Q extends NumericKey<S>,
  const As extends string = "vwap",
>(options: VwapOptions<S, P, Q, As>): FrameFn<S, VwapSchema<S, P, As>> {
  const price = requireKey(options.price, "ts.vwap({ price })");
  const size = requireKey(options.size, "ts.vwap({ size })");
  const as = requireKey(options.as ?? "vwap", "ts.vwap({ as })");

  return (frame) =>
    frame
      .untyped()
      .assign((r) => {
        const w = r[price]!.wavg(r[size]!);
        if (options.window !== undefined) {
          return {
            [as]: w.roll({
              window: options.window,
              ...(options.on !== undefined ? { on: options.on } : {}),
              ...(options.closed !== undefined ? { closed: options.closed } : {}),
              ...(options.by !== undefined ? { by: options.by } : {}),
              ...(options.minPeriods !== undefined ? { minPeriods: options.minPeriods } : {}),
            } as never),
          };
        }
        if (options.rows !== undefined) {
          return {
            [as]: w.roll({
              rows: options.rows,
              ...(options.orderBy !== undefined ? { orderBy: options.orderBy } : {}),
              ...(options.by !== undefined ? { by: options.by } : {}),
              ...(options.minPeriods !== undefined ? { minPeriods: options.minPeriods } : {}),
            } as never),
          };
        }
        return {
          [as]: w.cum({
            ...(options.by !== undefined ? { by: options.by } : {}),
            ...(options.orderBy !== undefined ? { orderBy: options.orderBy } : {}),
          } as never),
        };
      })
      .typed<VwapSchema<S, P, As>>();
}

// ---- ts.lagFeatures ---------------------------------------------------------

export interface LagFeaturesOptions<
  S extends Schema,
  K extends keyof S & string,
  Lags extends readonly number[],
  Prefix extends string = `${K}_lag`,
> {
  readonly value: K;
  readonly lags: Lags;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly prefix?: Prefix;
}

export type LagFeaturesSchema<
  S extends Schema,
  K extends keyof S & string,
  Lags extends readonly number[],
  Prefix extends string = `${K}_lag`,
> = AsSchema<
  Simplify<
    S & {
      readonly [N in Lags[number] as `${Prefix}${N}`]: PreserveCol<S, K, true>;
    }
  >
>;

/** Assign one lagged column `${prefix}${n}` per offset in `lags` via core `shift()`. */
export function lagFeatures<
  S extends Schema,
  const K extends keyof S & string,
  const Lags extends readonly [number, ...number[]],
  const Prefix extends string = `${K}_lag`,
>(options: LagFeaturesOptions<S, K, Lags, Prefix>): FrameFn<S, LagFeaturesSchema<S, K, Lags, Prefix>> {
  const value = requireKey(options.value, "ts.lagFeatures({ value })");
  const prefix = (options.prefix ?? `${value}_lag`) as string;
  if (!Array.isArray(options.lags) || !options.lags.length) {
    throw new ChdfError("E-TYPE", "ts.lagFeatures({ lags }) requires at least one lag offset.");
  }
  const lags = options.lags.map((n) => {
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new ChdfError("E-TYPE", `ts.lagFeatures lag must be a positive integer, not ${String(n)}.`);
    }
    return n;
  });
  const shiftOpts: Record<string, unknown> = {};
  if (options.by !== undefined) shiftOpts["by"] = options.by;
  if (options.orderBy !== undefined) shiftOpts["orderBy"] = options.orderBy;

  return (frame: Frame<S>) =>
    frame
      .untyped()
      .assign((r) => {
        const out: Record<string, unknown> = {};
        const col = r[value]!;
        for (const n of lags) out[`${prefix}${n}`] = col.shift(n, shiftOpts as never);
        return out as never;
      })
      .typed<LagFeaturesSchema<S, K, Lags, Prefix>>();
}

/** Namespace object for `frame.pipe(ts.ohlcv(...))` usage (§5.6). */
export const ts = Object.freeze({
  ohlcv,
  rollingStats,
  returns,
  zscore,
  vwap,
  lagFeatures,
});
