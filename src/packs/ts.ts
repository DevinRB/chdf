// Time-series helpers built on the public chdf contract (§3.2, §5.6; P2 #237, decision 0097).
//
// Pure, zero runtime dependencies, zero prototype patching, zero custom IR nodes.
// Every function expands to core chdf plan nodes through `.pipe()`, `.untyped()`, `.typed<Out>()`,
// `count()`, and `ident()`, deriving exact output schemas from core's schema helpers.

import type * as C from "../../spec/contracts.ts";
import type {
  Frame,
  FrameFn,
  LagFeaturesOptions,
  LagFeaturesSchema,
  NumericKey,
  OhlcvOptions,
  OhlcvSchema,
  ResampleFill,
  ReturnsOptions,
  ReturnsSchema,
  RollingStatsOptions,
  RollingStatsSchema,
  Schema,
  TemporalKey,
  VwapOptions,
  VwapSchema,
  ZScoreOptions,
  ZScoreSchema,
} from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { ChdfError, fail } from "../errors.ts";
import { count as countImpl } from "../expr.ts";
import { atMost, given } from "../takes.ts";

const count = countImpl as unknown as typeof C.count;

export type {
  LagFeaturesOptions,
  LagFeaturesSchema,
  OhlcvOptions,
  OhlcvSchema,
  ResampleFill,
  ReturnsOptions,
  ReturnsSchema,
  RollingStatsOptions,
  RollingStatsSchema,
  VwapOptions,
  VwapSchema,
  ZScoreOptions,
  ZScoreSchema,
};

const asList = (v: string | readonly string[] | undefined): readonly string[] | undefined =>
  v === undefined ? undefined : Array.isArray(v) ? v : [v as string];

function requireKey(name: unknown, what: string): string {
  if (typeof name !== "string" || !name.length) {
    throw new ChdfError("E-TYPE", `${what} requires a column name.`);
  }
  return ident(name);
}

function requireOptions<T extends object>(options: unknown, what: string): T {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return fail("E-TYPE", `${what} requires an options object.`);
  }
  return options as T;
}

function isFrameLike(v: unknown): boolean {
  return Boolean(
    v &&
      typeof v === "object" &&
      typeof (v as { untyped?: unknown }).untyped === "function" &&
      typeof (v as { assign?: unknown }).assign === "function",
  );
}

function requireFrame<S extends Schema>(frame: unknown, what: string): Frame<S> {
  if (!isFrameLike(frame)) {
    const got = frame === null ? "null" : frame === undefined ? "undefined" : Array.isArray(frame) ? "array" : typeof frame;
    fail("E-TYPE", `${what}() requires a Frame, got ${got}.`, {
      suggestion: "Pass a chdf Frame (from tableRef(), catalog().table(), or toLocal()) or compose via frame.pipe(...).",
    });
  }
  return frame as Frame<S>;
}

function dualTs<F>(what: string, keys: string, build: (options: any) => (frame: any) => any): F {
  const known = keys.split(" ");
  return ((...args: unknown[]): unknown => {
    atMost(what, 2, args.length);
    if (args.length === 0) return build(undefined);
    if (args.length === 1) {
      const a0 = args[0];
      if (isFrameLike(a0)) return build(undefined)(a0);
      given(a0, what, ...known);
      return build(a0);
    }
    const frame = requireFrame(args[0], what);
    const a1 = args[1];
    given(a1, what, ...known);
    return build(a1)(frame);
  }) as unknown as F;
}

function requirePrefix(prefix: unknown, fallback: string, what: string): string {
  if (prefix === undefined) return fallback;
  if (typeof prefix !== "string") {
    fail("E-TYPE", `${what}({ prefix }) must be a string, got ${prefix === null ? "null" : typeof prefix}.`);
  }
  return prefix;
}

function resolveOrderAlias(
  on: unknown,
  orderBy: unknown,
  what: string,
): unknown {
  if (on !== undefined && orderBy !== undefined) {
    fail("E-TYPE", `${what}() accepts at most one of \`on\` or \`orderBy\`.`);
  }
  return orderBy !== undefined ? orderBy : on !== undefined ? requireKey(on, `${what}({ on })`) : undefined;
}

// ---- ts.ohlcv ---------------------------------------------------------------

function ohlcvImpl<
  S extends Schema,
  const T extends TemporalKey<S> = TemporalKey<S>,
  const P extends NumericKey<S> = NumericKey<S>,
  const Q extends NumericKey<S> = never,
  const B extends keyof S & string = never,
>(rawOptions: OhlcvOptions<S, T, P, Q, B>): FrameFn<S, OhlcvSchema<S, T, P, Q, B>> {
  const options = requireOptions<OhlcvOptions<S, T, P, Q, B>>(rawOptions, "ts.ohlcv");
  const on = options.on === undefined ? undefined : requireKey(options.on, "ts.ohlcv({ on })");
  const price = requireKey(options.price, "ts.ohlcv({ price })");
  const size = options.size === undefined ? undefined : requireKey(options.size, "ts.ohlcv({ size })");
  const by = asList(options.by as string | readonly string[] | undefined)?.map((k) => requireKey(k, "ts.ohlcv({ by })"));
  const ord = options.orderBy === undefined ? undefined : { orderBy: options.orderBy as never };

  return (frame) => {
    const f = requireFrame<S>(frame, "ts.ohlcv");
    let effectiveOrd = ord;
    if (effectiveOrd === undefined && on !== undefined) {
      const roles = typeof f.roles === "function" ? f.roles().roles : undefined;
      const tieBreakSeq = roles?.tieBreakSeq;
      effectiveOrd = {
        orderBy: (tieBreakSeq !== undefined && tieBreakSeq !== on ? [on, tieBreakSeq] : on) as never,
      };
    }
    const resampled = f.untyped().resample(options.every, {
      ...(on !== undefined ? { on } : {}),
      ...(by ? { by } : {}),
      ...(options.tz !== undefined ? { tz: options.tz } : {}),
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.fill !== undefined ? { fill: options.fill } : {}),
    });
    const out = resampled.agg((r) => {
      const p = r[price]!;
      const base: Record<string, C.AggValue> = {
        open: effectiveOrd ? p.first(effectiveOrd) : p.first(),
        high: p.max(),
        low: p.min(),
        close: effectiveOrd ? p.last(effectiveOrd) : p.last(),
      };
      if (size !== undefined) {
        const q = r[size]!;
        base["volume"] = q.sum();
        base["vwap"] = p.wavg(q);
      }
      base["count"] = count();
      return base;
    });
    return out.typed<OhlcvSchema<S, T, P, Q, B>>();
  };
}

/**
 * OHLCV (open, high, low, close, optional volume & vwap, count) bar aggregation over a time column (§5.6).
 * Expands to core `resample().agg()` with exact `PreserveCol` / `SumCol` / `MeanCol` / `CountCol` output typing.
 */
export const ohlcv: typeof C.ts.ohlcv = /* @__PURE__ */ dualTs(
  "ts.ohlcv",
  "on every price size by orderBy tz label fill",
  ohlcvImpl,
);

// ---- ts.rollingStats --------------------------------------------------------

function rollingStatsImpl<
  S extends Schema,
  const K extends NumericKey<S>,
  const Prefix extends string = `${K}_`,
>(rawOptions: RollingStatsOptions<S, K, Prefix>): FrameFn<S, RollingStatsSchema<S, K, Prefix>> {
  const options = requireOptions<RollingStatsOptions<S, K, Prefix>>(rawOptions, "ts.rollingStats");
  const value = requireKey(options.value, "ts.rollingStats({ value })");
  const prefix = requirePrefix(options.prefix, `${value}_`, "ts.rollingStats");
  if (options.window !== undefined && options.rows !== undefined) {
    fail("E-TYPE", "ts.rollingStats() accepts either `window` or `rows`, not both.");
  }
  if (options.window === undefined && options.rows === undefined) {
    fail("E-TYPE", "ts.rollingStats() requires either `window` or `rows`.");
  }
  const rowsOrder = options.window === undefined ? resolveOrderAlias(options.on, options.orderBy, "ts.rollingStats") : undefined;
  const rollOpts: Record<string, unknown> = options.window !== undefined
    ? {
        window: options.window,
        ...(options.on !== undefined ? { on: options.on } : {}),
        ...(options.closed !== undefined ? { closed: options.closed } : {}),
      }
    : {
        rows: options.rows,
        ...(rowsOrder !== undefined ? { orderBy: rowsOrder } : {}),
      };
  if (options.by !== undefined) rollOpts["by"] = options.by;
  if (options.minPeriods !== undefined) rollOpts["minPeriods"] = options.minPeriods;

  return (frame) =>
    requireFrame<S>(frame, "ts.rollingStats")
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

/** Assign rolling mean, sample std, min, and max columns over either a fixed time window or a row window. */
export const rollingStats: typeof C.ts.rollingStats = /* @__PURE__ */ dualTs(
  "ts.rollingStats",
  "window on closed rows orderBy value by minPeriods prefix",
  rollingStatsImpl,
);

// ---- ts.returns -------------------------------------------------------------

function returnsImpl<
  S extends Schema,
  const K extends NumericKey<S>,
  const As extends string = `${K}_ret`,
  const Kind extends "simple" | "diff" = "simple",
>(rawOptions: ReturnsOptions<S, K, As, Kind>): FrameFn<S, ReturnsSchema<S, K, As, Kind>> {
  const options = requireOptions<ReturnsOptions<S, K, As, Kind>>(rawOptions, "ts.returns");
  const value = requireKey(options.value, "ts.returns({ value })");
  const as = requireKey(options.as ?? `${value}_ret`, "ts.returns({ as })");
  const periods = options.periods ?? 1;
  const kind = options.kind ?? "simple";
  if (kind !== "simple" && kind !== "diff") {
    fail("E-TYPE", `ts.returns({ kind }) must be "simple" or "diff", got ${JSON.stringify(kind)}.`);
  }
  const orderBy = resolveOrderAlias(options.on, options.orderBy, "ts.returns");
  const shiftOpts: Record<string, unknown> = {};
  if (options.by !== undefined) shiftOpts["by"] = options.by;
  if (orderBy !== undefined) shiftOpts["orderBy"] = orderBy;

  return (frame) =>
    requireFrame<S>(frame, "ts.returns")
      .untyped()
      .assign((r) => ({
        [as]: kind === "diff" ? r[value]!.diff(periods, shiftOpts as never) : r[value]!.pctChange(periods, shiftOpts as never),
      }))
      .typed<ReturnsSchema<S, K, As, Kind>>();
}

/** Assign simple percentage returns (`pctChange`) or differences (`diff`) over a numeric series. */
export const returns: typeof C.ts.returns = /* @__PURE__ */ dualTs(
  "ts.returns",
  "value periods kind by on orderBy as",
  returnsImpl,
);

// ---- ts.zscore --------------------------------------------------------------

function zscoreImpl<
  S extends Schema,
  const K extends NumericKey<S>,
  const As extends string = `${K}_zscore`,
>(rawOptions: ZScoreOptions<S, K, As>): FrameFn<S, ZScoreSchema<S, As>> {
  const options = requireOptions<ZScoreOptions<S, K, As>>(rawOptions, "ts.zscore");
  const value = requireKey(options.value, "ts.zscore({ value })");
  const as = requireKey(options.as ?? `${value}_zscore`, "ts.zscore({ as })");
  if (options.window !== undefined && options.rows !== undefined) {
    fail("E-TYPE", "ts.zscore() accepts either `window` or `rows`, not both.");
  }
  if (options.window === undefined && options.rows === undefined) {
    fail("E-TYPE", "ts.zscore() requires either `window` or `rows`.");
  }
  const rowsOrder = options.window === undefined ? resolveOrderAlias(options.on, options.orderBy, "ts.zscore") : undefined;
  const rollOpts: Record<string, unknown> = options.window !== undefined
    ? {
        window: options.window,
        ...(options.on !== undefined ? { on: options.on } : {}),
        ...(options.closed !== undefined ? { closed: options.closed } : {}),
      }
    : {
        rows: options.rows,
        ...(rowsOrder !== undefined ? { orderBy: rowsOrder } : {}),
      };
  if (options.by !== undefined) rollOpts["by"] = options.by;
  if (options.minPeriods !== undefined) rollOpts["minPeriods"] = options.minPeriods;

  return (frame) =>
    requireFrame<S>(frame, "ts.zscore")
      .untyped()
      .assign((r) => {
        const col = r[value]!;
        return {
          [as]: col.sub(col.mean().roll(rollOpts as never)).div(col.std().roll(rollOpts as never).nullIf(0)),
        };
      })
      .typed<ZScoreSchema<S, As>>();
}

/** Assign rolling z-score `(x - mean(x)) / nullIf(std(x), 0)` over a fixed time window or a row window (emits `NULL` when `std === 0`). */
export const zscore: typeof C.ts.zscore = /* @__PURE__ */ dualTs(
  "ts.zscore",
  "window on closed rows orderBy value by minPeriods as",
  zscoreImpl,
);

// ---- ts.vwap ----------------------------------------------------------------

function vwapImpl<
  S extends Schema,
  const P extends NumericKey<S>,
  const Q extends NumericKey<S>,
  const As extends string = "vwap",
>(rawOptions: VwapOptions<S, P, Q, As>): FrameFn<S, VwapSchema<S, P, As>> {
  const options = requireOptions<VwapOptions<S, P, Q, As>>(rawOptions, "ts.vwap");
  const price = requireKey(options.price, "ts.vwap({ price })");
  const size = requireKey(options.size, "ts.vwap({ size })");
  const as = requireKey(options.as ?? "vwap", "ts.vwap({ as })");
  if (options.window !== undefined && options.rows !== undefined) {
    fail("E-TYPE", "ts.vwap() accepts at most one of `window` or `rows`, not both.");
  }
  const nonWindowOrder = options.window === undefined ? resolveOrderAlias(options.on, options.orderBy, "ts.vwap") : undefined;

  return (frame) =>
    requireFrame<S>(frame, "ts.vwap")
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
              ...(nonWindowOrder !== undefined ? { orderBy: nonWindowOrder } : {}),
              ...(options.by !== undefined ? { by: options.by } : {}),
              ...(options.minPeriods !== undefined ? { minPeriods: options.minPeriods } : {}),
            } as never),
          };
        }
        return {
          [as]: w.cum({
            ...(options.by !== undefined ? { by: options.by } : {}),
            ...(nonWindowOrder !== undefined ? { orderBy: nonWindowOrder } : {}),
          } as never),
        };
      })
      .typed<VwapSchema<S, P, As>>();
}

/** Assign cumulative or rolling volume-weighted average price (`price.wavg(size)`). */
export const vwap: typeof C.ts.vwap = /* @__PURE__ */ dualTs(
  "ts.vwap",
  "price size window on closed rows by orderBy minPeriods as",
  vwapImpl,
);

// ---- ts.lagFeatures ---------------------------------------------------------

function lagFeaturesImpl<
  S extends Schema,
  const K extends keyof S & string,
  const Lags extends readonly [number, ...number[]],
  const Prefix extends string = `${K}_lag`,
>(rawOptions: LagFeaturesOptions<S, K, Lags, Prefix>): FrameFn<S, LagFeaturesSchema<S, K, Lags, Prefix>> {
  const options = requireOptions<LagFeaturesOptions<S, K, Lags, Prefix>>(rawOptions, "ts.lagFeatures");
  const value = requireKey(options.value, "ts.lagFeatures({ value })");
  const prefix = requirePrefix(options.prefix, `${value}_lag`, "ts.lagFeatures");
  if (!Array.isArray(options.lags) || !options.lags.length) {
    throw new ChdfError("E-TYPE", "ts.lagFeatures({ lags }) requires at least one lag offset.");
  }
  const lags = options.lags.map((n) => {
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new ChdfError("E-TYPE", `ts.lagFeatures lag must be a positive integer, not ${String(n)}.`);
    }
    return n;
  });
  const orderBy = resolveOrderAlias(options.on, options.orderBy, "ts.lagFeatures");
  const shiftOpts: Record<string, unknown> = {};
  if (options.by !== undefined) shiftOpts["by"] = options.by;
  if (orderBy !== undefined) shiftOpts["orderBy"] = orderBy;

  return (frame: Frame<S>) =>
    requireFrame<S>(frame, "ts.lagFeatures")
      .untyped()
      .assign((r) => {
        const out: Record<string, C.RowValue> = {};
        const col = r[value]!;
        for (const n of lags) out[`${prefix}${n}`] = col.shift(n, shiftOpts as never);
        return out;
      })
      .typed<LagFeaturesSchema<S, K, Lags, Prefix>>();
}

/** Assign one lagged column `${prefix}${n}` per offset in `lags` via core `shift()`. */
export const lagFeatures: typeof C.ts.lagFeatures = /* @__PURE__ */ dualTs(
  "ts.lagFeatures",
  "value lags by on orderBy prefix",
  lagFeaturesImpl,
);

/** Namespace object for `frame.pipe(ts.ohlcv(...))` and direct `ts.ohlcv(frame, ...)` usage (§5.6, decision 0220). */
export const ts: typeof C.ts = /* @__PURE__ */ Object.freeze({
  ohlcv,
  rollingStats,
  returns,
  zscore,
  vwap,
  lagFeatures,
});
