import type {
  Agg,
  AnyFrame,
  Frame,
  FrameFn,
  LocalFrame,
  NumericKey,
  Schema,
  TFloat,
} from "../../../spec/contracts.ts";
import type {
  EntityKeysOfFrame,
  FrameLike,
  MatchingFrame,
  SameFrame,
  SchemaOfFrame,
} from "../_types.ts";
import type {
  QfFloatExpr,
  ExecutionVsMidSchema,
  DrawdownSchema,
  RealizedVolSchema,
  ExecutionVsMidOptions,
  DrawdownOptions,
  RealizedVolOptions,
  SharpeOptions,
} from "./types.ts";
import { ident } from "../../classify.ts";
import { fail } from "../../errors.ts";
import { given, takes } from "../../takes.ts";
import { dualFrame, isDecimalCol, isFrameLike, requireCol, requireFrame, requirePrefix } from "../_cols.ts";
import {
  asFloatExpr,
  assertNoOnAndOrderBy,
  frameColsOf,
  hasColNamed,
  isPlainRecord,
  nonAdditiveRole,
  nonInferredEntityKeys,
  resolvePackOrder,
  resolveTimeCol,
  withOptionalRoles,
} from "../_shared.ts";
import { aggGuard, lit, rejectWindowAndRows, t, when } from "./helpers.ts";

// Microstructure & portfolio return transforms.

const EXECUTION_VS_MID_KEYS = [
  "on",
  "time",
  "side",
  "price",
  "bid",
  "ask",
  "tolerance",
  "tieBreak",
  "suffix",
] as const;

function validateExecutionVsMidOptions(opts: ExecutionVsMidOptions): void {
  if (opts.on !== undefined) {
    if (Array.isArray(opts.on)) {
      for (const c of opts.on) ident(c as string);
    } else {
      ident(opts.on as string);
    }
  }
  if (opts.time !== undefined) {
    if (typeof opts.time === "string") {
      ident(opts.time);
    } else if (Array.isArray(opts.time) && opts.time.length === 2) {
      ident(opts.time[0] as string);
      ident(opts.time[1] as string);
    } else {
      fail("E-TYPE", "qf.executionVsMid({ time }) must be a column name or [leftTime, rightTime] pair.");
    }
  }
  if (opts.price !== undefined) ident(opts.price);
  if (opts.bid !== undefined) ident(opts.bid);
  if (opts.ask !== undefined) ident(opts.ask);
  if (opts.side !== undefined) ident(opts.side);
  if (opts.tieBreak !== undefined && opts.tieBreak !== "unique") {
    const tbList = Array.isArray(opts.tieBreak) ? opts.tieBreak : [opts.tieBreak];
    for (const c of tbList) ident(c as string);
  }
}

function buildExecutionVsMid<
  L extends FrameLike,
  R extends MatchingFrame<L>,
  const On extends string = "sym",
  const RS extends string = "_right",
  const P extends string = "px",
  const B extends string = "bid",
  const A extends string = "ask",
>(
  trades: L,
  quotes: R,
  opts: ExecutionVsMidOptions<On, RS, P, B, A> = {},
): SameFrame<L, ExecutionVsMidSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, On, RS, P, B, A>> {
  const tradesFrame = requireFrame(trades, "qf.executionVsMid", "trades");
  const quotesFrame = requireFrame(quotes, "qf.executionVsMid", "quotes");
  const on =
    opts.on !== undefined
      ? opts.on
      : (() => {
          const tradeKeys = nonInferredEntityKeys(tradesFrame);
          const quoteCols = frameColsOf(quotesFrame);
          if (tradeKeys && (quoteCols.length === 0 || tradeKeys.every((k) => hasColNamed(quotesFrame, k)))) {
            return tradeKeys;
          }
          return "sym";
        })();
  const time =
    opts.time !== undefined
      ? opts.time
      : ([resolveTimeCol(tradesFrame, undefined, "ts"), resolveTimeCol(quotesFrame, undefined, "ts")] as const);
  const priceCol = ident(opts.price ?? "px");
  const bidCol = ident(opts.bid ?? "bid");
  const askCol = ident(opts.ask ?? "ask");
  const sideCol = opts.side ? ident(opts.side) : undefined;
  const tieBreak = opts.tieBreak ?? "unique";

  const onList = Array.isArray(on) ? on.map(ident) : [ident(on as string)];
  const [leftTime, rightTime] =
    typeof time === "string"
      ? [ident(time), ident(time)]
      : Array.isArray(time) && time.length === 2
        ? [ident(time[0]), ident(time[1])]
        : fail("E-TYPE", "qf.executionVsMid({ time }) must be a column name or [leftTime, rightTime] pair.");
  for (const c of onList) {
    requireCol(tradesFrame, c, { caller: "qf.executionVsMid", label: "on" });
    requireCol(quotesFrame, c, { caller: "qf.executionVsMid", label: "on" });
  }
  requireCol(tradesFrame, leftTime, { caller: "qf.executionVsMid", label: "time" });
  requireCol(quotesFrame, rightTime, { caller: "qf.executionVsMid", label: "time" });
  const pxMeta = requireCol(tradesFrame, priceCol, { numeric: true, caller: "qf.executionVsMid", label: "price" });
  if (sideCol) requireCol(tradesFrame, sideCol, { caller: "qf.executionVsMid", label: "side" });
  const bidMeta = requireCol(quotesFrame, bidCol, { numeric: true, caller: "qf.executionVsMid", label: "bid" });
  const askMeta = requireCol(quotesFrame, askCol, { numeric: true, caller: "qf.executionVsMid", label: "ask" });
  if (tieBreak !== "unique") {
    const tbList = Array.isArray(tieBreak) ? tieBreak : [tieBreak];
    for (const c of tbList) requireCol(quotesFrame, c, { caller: "qf.executionVsMid", label: "tieBreak" });
  }

  const priceInputs = [pxMeta, bidMeta, askMeta];
  const useDecimal =
    priceInputs.some(isDecimalCol) &&
    priceInputs.every((c) => c !== undefined && (c.rt.kind === "decimal" || c.rt.kind === "int")) &&
    Math.max(...priceInputs.map((c) => c?.rt.scale ?? 0)) <= 36;

  const joined = tradesFrame.untyped().asofJoin(quotesFrame.untyped(), {
    on: onList,
    time: [leftTime, rightTime],
    direction: "backward",
    how: "left",
    tieBreak,
    ...(opts.tolerance !== undefined ? { tolerance: opts.tolerance } : {}),
    ...(opts.suffix !== undefined ? { suffix: opts.suffix } : {}),
  });

  const out = joined.assign((r) => {
    if (useDecimal) {
      const bid = r[bidCol]!;
      const ask = r[askCol]!;
      const px = r[priceCol]!;
      const mid = bid.add(ask).mul(lit("0.5", t.Decimal(2, 1)));
      const spread = ask.sub(bid);
      const rawSlip = px.sub(mid);
      const slippage = sideCol
        ? when([[r[sideCol]!.cast(t.String).str.lower().eq("sell"), rawSlip.neg()]], rawSlip)
        : rawSlip;
      const midF = mid.cast(t.Float64);
      const slipF = slippage.cast(t.Float64);
      const slippageBps = when([[midF.notNull().and(midF.gt(0)).and(slipF.notNull()), slipF.div(midF).mul(10_000)]], null);
      return {
        mid,
        spread,
        slippage,
        slippage_bps: slippageBps,
      };
    }
    const bid = r[bidCol]!.cast(t.Float64).nanToNull();
    const ask = r[askCol]!.cast(t.Float64).nanToNull();
    const px = r[priceCol]!.cast(t.Float64).nanToNull();
    const mid = bid.add(ask).mul(0.5);
    const spread = ask.sub(bid);
    const rawSlip = px.sub(mid);
    const slippage = sideCol
      ? when([[r[sideCol]!.cast(t.String).str.lower().eq("sell"), rawSlip.neg()]], rawSlip)
      : rawSlip;
    const slippageBps = when([[mid.notNull().and(mid.gt(0)).and(slippage.notNull()), slippage.div(mid).mul(10_000)]], null);
    return {
      mid,
      spread,
      slippage,
      slippage_bps: slippageBps,
    };
  });

  return withOptionalRoles(out, {
    measures: Object.freeze([
      Object.freeze(["mid", nonAdditiveRole("Quote midpoint price cannot be summed across trades.")] as const),
      Object.freeze(["spread", nonAdditiveRole("Bid-ask spread cannot be summed across trades.")] as const),
      Object.freeze(["slippage_bps", nonAdditiveRole("Basis-point execution slippage cannot be summed or naively averaged without notional weighting.")] as const),
    ]),
  }).typed<ExecutionVsMidSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, On, RS, P, B, A>>() as unknown as SameFrame<
    L,
    ExecutionVsMidSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, On, RS, P, B, A>
  >;
}

type ExecutionVsMidDefaultOn<L, R> =
  [EntityKeysOfFrame<L>] extends [never]
    ? "sym"
    : EntityKeysOfFrame<L> extends keyof SchemaOfFrame<R>
      ? EntityKeysOfFrame<L>
      : "sym";

export interface ExecutionVsMidFn {
  <
    L extends FrameLike,
    R extends MatchingFrame<L>,
    const RS extends string = "_right",
    const P extends string = "px",
    const B extends string = "bid",
    const A extends string = "ask",
  >(
    trades: L,
    quotes: R,
    opts: ExecutionVsMidOptions<never, RS, P, B, A> & { readonly on: readonly [] },
  ): SameFrame<L, ExecutionVsMidSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, never, RS, P, B, A>>;
  <
    L extends FrameLike,
    R extends MatchingFrame<L>,
    const On extends string = never,
    const RS extends string = "_right",
    const P extends string = "px",
    const B extends string = "bid",
    const A extends string = "ask",
  >(
    trades: L,
    quotes: R,
    opts?: ExecutionVsMidOptions<On, RS, P, B, A>,
  ): SameFrame<
    L,
    ExecutionVsMidSchema<
      SchemaOfFrame<L>,
      SchemaOfFrame<R>,
      [On] extends [never] ? ExecutionVsMidDefaultOn<L, R> : On,
      RS,
      P,
      B,
      A
    >
  >;
  <
    R extends FrameLike,
    const On extends string = "sym",
    const RS extends string = "_right",
    const P extends string = "px",
    const B extends string = "bid",
    const A extends string = "ask",
  >(
    quotes: R,
    opts?: ExecutionVsMidOptions<On, RS, P, B, A>,
  ): R extends { readonly sql: unknown }
    ? <S extends Schema>(trades: Frame<S>) => Frame<ExecutionVsMidSchema<S, SchemaOfFrame<R>, On, RS, P, B, A>>
    : <S extends Schema>(trades: LocalFrame<S>) => LocalFrame<ExecutionVsMidSchema<S, SchemaOfFrame<R>, On, RS, P, B, A>>;
}

/**
 * Join `trades` to `quotes` with a causal backward `asofJoin` and compute quote `mid`, `spread`,
 * signed `slippage` (`+1` for buy, `-1` for sell), and `slippage_bps` (`spec/contracts.ts` §12).
 * Supports both direct `qf.executionVsMid(trades, quotes, opts?)` and curried `trades.pipe(qf.executionVsMid(quotes, opts?))` (decision 0228).
 */
export const executionVsMid: ExecutionVsMidFn = /* @__PURE__ */ takes(
  "qf.executionVsMid",
  "3 on time side price bid ask tolerance tieBreak suffix",
  ((...args: unknown[]): unknown => {
    if (args.length === 0) {
      requireFrame(undefined, "qf.executionVsMid", "trades");
    }
    if (args.length === 1) {
      const quotes = requireFrame(args[0], "qf.executionVsMid", "quotes");
      return (trades: AnyFrame) => buildExecutionVsMid(trades, quotes, {});
    }
    if (args.length === 2) {
      if (isFrameLike(args[1])) {
        return buildExecutionVsMid(args[0] as AnyFrame, args[1], {});
      }
      if (args[1] === undefined || isPlainRecord(args[1])) {
        const quotes = requireFrame(args[0], "qf.executionVsMid", "quotes");
        const opts = given(args[1], "qf.executionVsMid", ...EXECUTION_VS_MID_KEYS) as ExecutionVsMidOptions;
        validateExecutionVsMidOptions(opts);
        return (trades: AnyFrame) => buildExecutionVsMid(trades, quotes, opts);
      }
      requireFrame(args[1], "qf.executionVsMid", "quotes");
    }
    return buildExecutionVsMid(args[0] as AnyFrame, args[1] as AnyFrame, (args[2] ?? {}) as ExecutionVsMidOptions);
  }) as (...args: never[]) => unknown,
) as unknown as ExecutionVsMidFn;

/**
 * Causal running peak and drawdown (`<prefix>peak`, `<prefix>drawdown`, `<prefix>drawdown_pct`).
 * Certified causal by `checkCausal()`.
 */
export const drawdown: {
  <F extends FrameLike, const K extends NumericKey<SchemaOfFrame<F>>, const Prefix extends string = "">(
    frame: F,
    opts: DrawdownOptions<SchemaOfFrame<F>, K, Prefix>,
  ): SameFrame<F, DrawdownSchema<SchemaOfFrame<F>, K, Prefix>>;
  <S extends Schema, const K extends NumericKey<S>, const Prefix extends string = "">(
    opts: DrawdownOptions<S, K, Prefix>,
  ): FrameFn<S, DrawdownSchema<S, K, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "qf.drawdown",
  "value on by orderBy prefix",
  <
    S extends Schema,
    const K extends NumericKey<S>,
    const Prefix extends string = "",
  >(opts: DrawdownOptions<S, K, Prefix>): FrameFn<S, DrawdownSchema<S, K, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.drawdown() takes an options record.");
    assertNoOnAndOrderBy("qf.drawdown", opts.on, opts.orderBy);
    const valCol = ident(opts.value);
    const prefix = requirePrefix(opts.prefix, "qf.drawdown");
    const peakName = ident(`${prefix}peak`);
    const ddName = ident(`${prefix}drawdown`);
    const ddPctName = ident(`${prefix}drawdown_pct`);
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.drawdown");
      const valMeta = requireCol(frame, valCol, { numeric: true, caller: "qf.drawdown", label: "value" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.drawdown", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "qf.drawdown", label: "on" });
      const keepDecimal = isDecimalCol(valMeta);
      const u = frame.untyped();
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol, undefined, "qf.drawdown");
      const cumOpts = {
        ...(byList ? { by: byList } : {}),
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
      };
      const out = u
        .assign((r) => ({
          [peakName]: (keepDecimal ? r[valCol]! : r[valCol]!.cast(t.Float64).nanToNull()).max().cum(cumOpts),
        }))
        .assign((r) => {
          if (keepDecimal) {
            const v = r[valCol]!;
            const pk = r[peakName]!;
            const dd = v.sub(pk);
            const pkF = pk.cast(t.Float64);
            const ddF = dd.cast(t.Float64);
            const ddPct = when([[v.notNull().and(pkF.notNull()).and(pkF.gt(0)), ddF.div(pkF)]], null);
            return {
              [ddName]: dd,
              [ddPctName]: ddPct,
            };
          }
          const v = r[valCol]!.cast(t.Float64).nanToNull();
          const pk = r[peakName]!.cast(t.Float64);
          const dd = v.sub(pk);
          const ddPct = when([[v.notNull().and(pk.notNull()).and(pk.gt(0)), dd.div(pk)]], null);
          return {
            [ddName]: dd,
            [ddPctName]: ddPct,
          };
        });
      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([peakName, nonAdditiveRole("Running high-water peak cannot be summed across bars.")] as const),
          Object.freeze([ddName, nonAdditiveRole("Running drawdown cannot be summed or averaged across bars.")] as const),
          Object.freeze([ddPctName, nonAdditiveRole("Percentage drawdown cannot be summed or averaged across bars.")] as const),
        ]),
      }).typed<DrawdownSchema<S, K, Prefix>>();
    }) as FrameFn<S, DrawdownSchema<S, K, Prefix>>;
  },
);

/**
 * Causal trailing realized volatility over log-returns (`ln(p_t / p_{t-1})`), annualized by `sqrt(annualize)`
 * (default `252`). Certified causal by `checkCausal()`.
 */
export const realizedVol: {
  <F extends FrameLike, const K extends NumericKey<SchemaOfFrame<F>>, const As extends string = "realized_vol">(
    frame: F,
    opts: RealizedVolOptions<SchemaOfFrame<F>, K, As>,
  ): SameFrame<F, RealizedVolSchema<SchemaOfFrame<F>, As>>;
  <S extends Schema, const K extends NumericKey<S>, const As extends string = "realized_vol">(
    opts: RealizedVolOptions<S, K, As>,
  ): FrameFn<S, RealizedVolSchema<S, As>>;
} = /* @__PURE__ */ dualFrame(
  "qf.realizedVol",
  "price on by orderBy window rows minPeriods annualize ddof method zeroMean as",
  <
    S extends Schema,
    const K extends NumericKey<S>,
    const As extends string = "realized_vol",
  >(opts: RealizedVolOptions<S, K, As>): FrameFn<S, RealizedVolSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.realizedVol() takes an options record.");
    rejectWindowAndRows(opts, "qf.realizedVol");
    assertNoOnAndOrderBy("qf.realizedVol", opts.on, opts.orderBy);
    const priceCol = ident(opts.price);
    const outCol = ident(opts.as ?? "realized_vol");
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.realizedVol({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const method = opts.method ?? "log";
    if (method !== "log" && method !== "simple") {
      fail("E-TYPE", `qf.realizedVol({ method }) must be "log" or "simple", got ${JSON.stringify(method)}.`);
    }
    const zeroMean = opts.zeroMean ?? false;
    if (typeof zeroMean !== "boolean") {
      fail("E-TYPE", `qf.realizedVol({ zeroMean }) must be a boolean, got ${typeof zeroMean}.`);
    }
    const scale = Math.sqrt(annualize);
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;
    const scratchRet = "__qf_log_ret";
    const scratchRetSq = "__qf_log_ret_sq";
    const scratchMeanSq = "__qf_mean_ret_sq";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.realizedVol");
      requireCol(frame, priceCol, { numeric: true, caller: "qf.realizedVol", label: "price" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.realizedVol", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "qf.realizedVol", label: "on" });
      const u = frame.untyped();
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const shiftOpts = {
        ...(byList ? { by: byList } : {}),
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
      };
      const rows = opts.window === undefined ? (opts.rows ?? 20) : undefined;
      const minPeriods = opts.minPeriods ?? (rows !== undefined && rows < 2 ? 1 : 2);
      const rollOpts =
        opts.window !== undefined
          ? {
              window: opts.window,
              ...(onCol !== undefined ? { on: onCol } : {}),
              ...(byList ? { by: byList } : {}),
              minPeriods,
            }
          : {
              rows: rows!,
              ...(byList ? { by: byList } : {}),
              ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
              minPeriods,
            };
      const withRet = u.assign((r) => {
        const px = r[priceCol]!.cast(t.Float64).nanToNull();
        const prev = px.shift(1, shiftOpts);
        const retExpr =
          method === "simple"
            ? when([[prev.notNull().and(prev.gt(0)).and(px.notNull()), px.sub(prev).div(prev)]], null)
            : when([[prev.notNull().and(prev.gt(0)).and(px.notNull()).and(px.gt(0)), px.div(prev).ln()]], null);
        return { [scratchRet]: retExpr };
      });

      const out = zeroMean
        ? withRet
            .assign((r) => {
              const ret = r[scratchRet]!.cast(t.Float64);
              return { [scratchRetSq]: ret.mul(ret) };
            })
            .assign((r) => ({
              [scratchMeanSq]: r[scratchRetSq]!.cast(t.Float64).mean().roll(rollOpts as never),
            }))
            .assign((r) => {
              const m = r[scratchMeanSq]!.cast(t.Float64);
              return {
                [outCol]: when([[m.notNull().and(m.ge(0)), m.sqrt().mul(scale)]], null),
              };
            })
            .drop(scratchRet, scratchRetSq, scratchMeanSq)
        : withRet
            .assign((r) => ({
              [outCol]: r[scratchRet]!.cast(t.Float64).std({ ddof: opts.ddof ?? 1 }).roll(rollOpts as never).mul(scale),
            }))
            .drop(scratchRet);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([outCol, nonAdditiveRole("Annualized realized volatility cannot be summed or averaged.")] as const),
        ]),
      }).typed<RealizedVolSchema<S, As>>();
    }) as FrameFn<S, RealizedVolSchema<S, As>>;
  },
);

/**
 * Annualized Sharpe ratio aggregate reduction: `((mean(r) - riskFree) / std(r)) * sqrt(annualize)`.
 * `riskFree` is a per-period scalar rate matching the periodicity of `returns` (for example `rf_annual / 252` for daily returns).
 * Composes directly inside `.agg(...)` or `.groupBy(...).agg(...)`.
 * Returns `NULL` (never `±Inf`/`NaN`) when `std(r)` is zero or undefined (fewer than `ddof + 1` non-null
 * observations). NaN returns are treated as missing (skipped), like `skewness`/`cagr`.
 */
export const sharpe: (opts: SharpeOptions) => Agg<TFloat, true> = /* @__PURE__ */ takes(
  "qf.sharpe",
  "1 returns riskFree annualize ddof",
  (opts: SharpeOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.sharpe() takes an options record.");
    const ret = asFloatExpr(opts.returns, "returns").nanToNull() as unknown as QfFloatExpr;
    const rf = opts.riskFree ?? 0;
    if (typeof rf !== "number" || !Number.isFinite(rf)) fail("E-TYPE", `qf.sharpe({ riskFree }) must be a finite number.`);
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.sharpe({ annualize }) must be a positive finite number.`);
    }
    const scale = Math.sqrt(annualize);
    const meanEx = rf === 0 ? ret.mean() : ret.mean().sub(rf);
    const stdEx = ret.std({ ddof: opts.ddof ?? 1 });
    return aggGuard(stdEx.gt(0), meanEx.div(stdEx).mul(scale));
  },
);
