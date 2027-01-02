import type {
  Frame,
  FrameFn,
  NumericKey,
  Schema,
} from "../../../spec/contracts.ts";
import type { FrameLike, SameFrame, SchemaOfFrame } from "../_types.ts";
import type {
  QfFloatExpr,
  VolRegimeSchema,
  ParkinsonVolSchema,
  ForwardVolOptions,
  EventVolOptions,
  EventVolResult,
  CleanVolOptions,
  WeightedVegaOptions,
  StraddleApproxOptions,
  ImpliedDailyMoveOptions,
  ImpliedDailyMoveResult,
  NormalizedSkewOptions,
  NormalizedSkewResult,
  VrpOptions,
  VrpResult,
  OptionPnlDecompOptions,
  OptionPnlDecompResult,
  VolRegimeOptions,
  ParkinsonVolOptions,
  VolDragOptions,
  VolDragResult,
  KellyOptions,
  KellyResult,
} from "./types.ts";
import { ident } from "../../classify.ts";
import { fail } from "../../errors.ts";
import { takes } from "../../takes.ts";
import { dualFrame, requireCol, requireFrame, requirePrefix } from "../_cols.ts";
import { asFloatExpr, assertNoOnAndOrderBy, nonAdditiveRole, resolvePackOrder, withOptionalRoles } from "../_shared.ts";
import { clampExpr, lit, rejectWindowAndRows, t, when } from "./helpers.ts";

// Volatility surface, term-structure, regime & sizing analytics (decision 0115).

const SQRT_2_OVER_PI = 0.7978845608028654; // Math.sqrt(2 / Math.PI)
const PARKINSON_DENOM = 2.772588722239781; // 4 * Math.LN2

/**
 * Forward volatility between `nearTime` and `farTime` from variance additivity:
 * `sqrt((farVol^2 * farTime - nearVol^2 * nearTime) / (farTime - nearTime))`.
 * Returns `NULL` when `farTime <= nearTime` or calendar variance is negative.
 */
export const forwardVol: (opts: ForwardVolOptions) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.forwardVol",
  "1 nearVol farVol nearTime farTime",
  (opts: ForwardVolOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.forwardVol() takes an options record.");
    const nearV = asFloatExpr(opts.nearVol, "nearVol");
    const farV = asFloatExpr(opts.farVol, "farVol");
    const nearT = asFloatExpr(opts.nearTime, "nearTime");
    const farT = asFloatExpr(opts.farTime, "farTime");
    const dt = farT.sub(nearT) as unknown as QfFloatExpr;
    const fwdVar = farV.mul(farV).mul(farT).sub(nearV.mul(nearV).mul(nearT)).div(dt) as unknown as QfFloatExpr;
    const valid = dt.gt(0).and(nearT.ge(0)).and(nearV.ge(0)).and(farV.ge(0)).and(fwdVar.ge(0));
    return when([[valid, fwdVar.sqrt()]], null) as unknown as QfFloatExpr;
  },
);

/**
 * Extract implied event volatility, 1-SD event move, ATM straddle/MAD move (`sqrt(2/pi) * eventMoveStd`),
 * and event share of total term variance from a term volatility and clean non-event base volatility.
 */
export const eventVol: (opts: EventVolOptions) => EventVolResult = /* @__PURE__ */ takes(
  "qf.eventVol",
  "1 termVol baseVol termDays eventDays annualize",
  (opts: EventVolOptions): EventVolResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.eventVol() takes an options record.");
    const termV = asFloatExpr(opts.termVol, "termVol");
    const baseV = asFloatExpr(opts.baseVol, "baseVol");
    const termD = asFloatExpr(opts.termDays, "termDays");
    const eventD = opts.eventDays !== undefined ? asFloatExpr(opts.eventDays, "eventDays") : (lit(1, t.Float64) as unknown as QfFloatExpr);
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.eventVol({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }

    const totalVar = termD.mul(termV).mul(termV) as unknown as QfFloatExpr;
    const baseTotalVar = termD.sub(eventD).mul(baseV).mul(baseV) as unknown as QfFloatExpr;
    const evTotalVar = totalVar.sub(baseTotalVar) as unknown as QfFloatExpr;
    const valid = termD.gt(0).and(eventD.gt(0)).and(termD.ge(eventD)).and(termV.ge(0)).and(baseV.ge(0)).and(evTotalVar.ge(0));

    const evVolExpr = when([[valid, evTotalVar.div(eventD).sqrt()]], null) as unknown as QfFloatExpr;
    const evStdExpr = when([[valid, evTotalVar.div(annualize).sqrt()]], null) as unknown as QfFloatExpr;
    const evStraddleExpr = when(
      [[valid, evTotalVar.div(annualize).sqrt().mul(SQRT_2_OVER_PI)]],
      null,
    ) as unknown as QfFloatExpr;
    const evShareExpr = when([[valid.and(totalVar.gt(0)), evTotalVar.div(totalVar)]], null) as unknown as QfFloatExpr;

    return Object.freeze({
      eventVol: evVolExpr,
      eventMoveStd: evStdExpr,
      eventStraddlePct: evStraddleExpr,
      eventVarShare: evShareExpr,
    });
  },
);

/**
 * Inverse of `eventVol()`: strip an implied/assumed event move out of a dirty term volatility
 * to recover the clean (ex-event) annualized base volatility.
 */
export const cleanVol: (opts: CleanVolOptions) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.cleanVol",
  "1 termVol eventMovePct termDays eventDays annualize moveIsStd",
  (opts: CleanVolOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.cleanVol() takes an options record.");
    const termV = asFloatExpr(opts.termVol, "termVol");
    const movePct = asFloatExpr(opts.eventMovePct, "eventMovePct");
    const termD = asFloatExpr(opts.termDays, "termDays");
    const eventD = opts.eventDays !== undefined ? asFloatExpr(opts.eventDays, "eventDays") : (lit(1, t.Float64) as unknown as QfFloatExpr);
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.cleanVol({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const moveIsStd = opts.moveIsStd ?? false;
    if (typeof moveIsStd !== "boolean") {
      fail("E-TYPE", `qf.cleanVol({ moveIsStd }) must be a boolean, got ${typeof moveIsStd}.`);
    }

    const evStd = moveIsStd ? movePct : (movePct.div(SQRT_2_OVER_PI) as unknown as QfFloatExpr);
    const evTotalVar = evStd.mul(evStd).mul(annualize) as unknown as QfFloatExpr;
    const cleanDays = termD.sub(eventD) as unknown as QfFloatExpr;
    const remVar = termD.mul(termV).mul(termV).sub(evTotalVar) as unknown as QfFloatExpr;
    const valid = cleanDays.gt(0).and(eventD.ge(0)).and(termV.ge(0)).and(movePct.ge(0)).and(remVar.ge(0));
    return when([[valid, remVar.div(cleanDays).sqrt()]], null) as unknown as QfFloatExpr;
  },
);

/**
 * Term-structure-normalized weighted vega: `vega * sqrt((fulcrumDays / dayCountBasis) / time)`.
 * Normalizes vega exposures across maturities to a common fulcrum tenor (default 30d / 365).
 */
export const weightedVega: (opts: WeightedVegaOptions) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.weightedVega",
  "1 vega time fulcrumDays dayCountBasis annualize",
  (opts: WeightedVegaOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.weightedVega() takes an options record.");
    if (opts.dayCountBasis !== undefined && opts.annualize !== undefined) {
      fail("E-TYPE", "qf.weightedVega() accepts at most one of `dayCountBasis` or `annualize`.");
    }
    const vega = asFloatExpr(opts.vega, "vega");
    const T = asFloatExpr(opts.time, "time");
    const fulcrumDays = opts.fulcrumDays ?? 30;
    if (typeof fulcrumDays !== "number" || !Number.isFinite(fulcrumDays) || fulcrumDays <= 0) {
      fail("E-TYPE", `qf.weightedVega({ fulcrumDays }) must be a positive finite number, got ${String(fulcrumDays)}.`);
    }
    const basis = opts.dayCountBasis ?? opts.annualize ?? 365;
    if (typeof basis !== "number" || !Number.isFinite(basis) || basis <= 0) {
      const optName = opts.dayCountBasis !== undefined ? "dayCountBasis" : "annualize";
      fail("E-TYPE", `qf.weightedVega({ ${optName} }) must be a positive finite number, got ${String(basis)}.`);
    }
    const fulcrumT = fulcrumDays / basis;
    return when([[T.gt(0), vega.mul(lit(fulcrumT, t.Float64).div(T).sqrt())]], null) as unknown as QfFloatExpr;
  },
);

/**
 * ATM straddle price approximation: `sqrt(2 / pi) * spot * vol * sqrt(time)` (~`0.7979 * S * sigma * sqrt(T)`).
 */
export const straddleApprox: (opts: StraddleApproxOptions) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.straddleApprox",
  "1 spot vol time",
  (opts: StraddleApproxOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.straddleApprox() takes an options record.");
    const S = asFloatExpr(opts.spot, "spot");
    const sigma = asFloatExpr(opts.vol, "vol");
    const T = asFloatExpr(opts.time, "time");
    const valid = S.ge(0).and(sigma.ge(0)).and(T.ge(0));
    return when([[valid, S.mul(sigma).mul(T.sqrt()).mul(SQRT_2_OVER_PI)]], null) as unknown as QfFloatExpr;
  },
);

/**
 * Implied 1-day standard deviation (`vol / sqrt(annualize)`) and 1-day ATM straddle/MAD breakeven
 * (`sqrt(2 / pi) * dailyStd`). Pass `annualize: 256` for the exact Rule-of-16 (`vol / 16`).
 */
export const impliedDailyMove: (opts: ImpliedDailyMoveOptions) => ImpliedDailyMoveResult = /* @__PURE__ */ takes(
  "qf.impliedDailyMove",
  "1 vol annualize",
  (opts: ImpliedDailyMoveOptions): ImpliedDailyMoveResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.impliedDailyMove() takes an options record.");
    const sigma = asFloatExpr(opts.vol, "vol");
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.impliedDailyMove({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const invSqrtA = 1 / Math.sqrt(annualize);
    const dailyStd = when([[sigma.ge(0), sigma.mul(invSqrtA)]], null) as unknown as QfFloatExpr;
    const dailyStraddlePct = when([[sigma.ge(0), sigma.mul(invSqrtA * SQRT_2_OVER_PI)]], null) as unknown as QfFloatExpr;
    return Object.freeze({ dailyStd, dailyStraddlePct });
  },
);

/**
 * Vol-regime-invariant skew comparison: `normalizedSkew = wingVol / atmVol - 1` and `volSpread = wingVol - atmVol`.
 * When `spot`, `strike`, and `time` are all supplied, also computes standardized moneyness
 * `ln(strike / spot) / (atmVol * sqrt(time))`.
 */
export const normalizedSkew: (opts: NormalizedSkewOptions) => NormalizedSkewResult = /* @__PURE__ */ takes(
  "qf.normalizedSkew",
  "1 wingVol atmVol spot strike time",
  (opts: NormalizedSkewOptions): NormalizedSkewResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.normalizedSkew() takes an options record.");
    const wingV = asFloatExpr(opts.wingVol, "wingVol");
    const atmV = asFloatExpr(opts.atmVol, "atmVol");
    const volSpread = wingV.sub(atmV) as unknown as QfFloatExpr;
    const normSkew = when([[atmV.gt(0), wingV.div(atmV).sub(1)]], null) as unknown as QfFloatExpr;

    const hasSpot = opts.spot !== undefined;
    const hasStrike = opts.strike !== undefined;
    const hasTime = opts.time !== undefined;
    if (hasSpot || hasStrike || hasTime) {
      if (!(hasSpot && hasStrike && hasTime)) {
        fail("E-TYPE", "qf.normalizedSkew() requires all three of `spot`, `strike`, and `time` when computing stdMoneyness.");
      }
      const S = asFloatExpr(opts.spot!, "spot");
      const K = asFloatExpr(opts.strike!, "strike");
      const T = asFloatExpr(opts.time!, "time");
      const valid = S.gt(0).and(K.gt(0)).and(atmV.gt(0)).and(T.gt(0));
      const stdMoneyness = when(
        [[valid, K.div(S).ln().div(atmV.mul(T.sqrt()))]],
        null,
      ) as unknown as QfFloatExpr;
      return Object.freeze({ normalizedSkew: normSkew, volSpread, stdMoneyness });
    }

    return Object.freeze({ normalizedSkew: normSkew, volSpread });
  },
);

/**
 * Variance Risk Premium (VRP) metrics comparing implied vs. realized volatility:
 * `volSpread = iv - rv`, `volRatio = iv / rv`, and `varSpread = iv^2 - rv^2`.
 */
export const vrp: (opts: VrpOptions) => VrpResult = /* @__PURE__ */ takes(
  "qf.vrp",
  "1 impliedVol realizedVol",
  (opts: VrpOptions): VrpResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.vrp() takes an options record.");
    const iv = asFloatExpr(opts.impliedVol, "impliedVol");
    const rv = asFloatExpr(opts.realizedVol, "realizedVol");
    const volSpread = iv.sub(rv) as unknown as QfFloatExpr;
    const volRatio = when([[rv.gt(0), iv.div(rv)]], null) as unknown as QfFloatExpr;
    const varSpread = iv.mul(iv).sub(rv.mul(rv)) as unknown as QfFloatExpr;
    return Object.freeze({ volSpread, volRatio, varSpread });
  },
);

/**
 * First- and second-order options P&L decomposition including realized-vol (`gamma + theta`),
 * theoretical delta-hedged variance P&L (`0.5 * gamma * (dSpot^2 - (spot * vol)^2 * dt)`),
 * optional `vannaPnl`, `volgaPnl`, and `unexplainedPnl`.
 */
export const optionPnlDecomp: (opts: OptionPnlDecompOptions) => OptionPnlDecompResult = /* @__PURE__ */ takes(
  "qf.optionPnlDecomp",
  "1 spot dSpot vol dVol dt delta gamma vega theta vanna volga actualPnl contracts multiplier",
  (opts: OptionPnlDecompOptions): OptionPnlDecompResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.optionPnlDecomp() takes an options record.");
    const S = asFloatExpr(opts.spot, "spot");
    const dS = asFloatExpr(opts.dSpot, "dSpot");
    const vol = asFloatExpr(opts.vol, "vol");
    const dVol = asFloatExpr(opts.dVol, "dVol");
    const dt = asFloatExpr(opts.dt, "dt");
    const delta = asFloatExpr(opts.delta, "delta");
    const gamma = asFloatExpr(opts.gamma, "gamma");
    const vega = asFloatExpr(opts.vega, "vega");
    const theta = asFloatExpr(opts.theta, "theta");

    const scale = (ex: QfFloatExpr): QfFloatExpr => {
      let out = ex;
      if (opts.contracts !== undefined) out = out.mul(asFloatExpr(opts.contracts, "contracts")) as unknown as QfFloatExpr;
      if (opts.multiplier !== undefined) out = out.mul(asFloatExpr(opts.multiplier, "multiplier")) as unknown as QfFloatExpr;
      return out;
    };

    const deltaPnl = scale(delta.mul(dS) as unknown as QfFloatExpr);
    const gammaPnl = scale(gamma.mul(dS).mul(dS).mul(0.5) as unknown as QfFloatExpr);
    const thetaPnl = scale(theta.mul(dt) as unknown as QfFloatExpr);
    const vegaPnl = scale(vega.mul(dVol) as unknown as QfFloatExpr);
    const realizedVolPnl = gammaPnl.add(thetaPnl) as unknown as QfFloatExpr;
    const expectedMoveSq = S.mul(vol).mul(S.mul(vol)).mul(dt) as unknown as QfFloatExpr;
    const variancePnl = scale(gamma.mul(dS.mul(dS).sub(expectedMoveSq)).mul(0.5) as unknown as QfFloatExpr);

    const vannaPnl =
      opts.vanna !== undefined
        ? scale(asFloatExpr(opts.vanna, "vanna").mul(dS).mul(dVol) as unknown as QfFloatExpr)
        : undefined;
    const volgaPnl =
      opts.volga !== undefined
        ? scale(asFloatExpr(opts.volga, "volga").mul(dVol).mul(dVol).mul(0.5) as unknown as QfFloatExpr)
        : undefined;

    let volPnl = realizedVolPnl.add(vegaPnl) as unknown as QfFloatExpr;
    if (vannaPnl !== undefined) volPnl = volPnl.add(vannaPnl) as unknown as QfFloatExpr;
    if (volgaPnl !== undefined) volPnl = volPnl.add(volgaPnl) as unknown as QfFloatExpr;

    const totalPnl = deltaPnl.add(volPnl) as unknown as QfFloatExpr;
    const unexplainedPnl =
      opts.actualPnl !== undefined
        ? (asFloatExpr(opts.actualPnl, "actualPnl").sub(totalPnl) as unknown as QfFloatExpr)
        : undefined;

    return Object.freeze({
      deltaPnl,
      gammaPnl,
      thetaPnl,
      vegaPnl,
      realizedVolPnl,
      variancePnl,
      volPnl,
      ...(vannaPnl !== undefined ? { vannaPnl } : {}),
      ...(volgaPnl !== undefined ? { volgaPnl } : {}),
      totalPnl,
      ...(unexplainedPnl !== undefined ? { unexplainedPnl } : {}),
    });
  },
);

/**
 * Causal path-dependence and volatility regime diagnostics (`<prefix>rv_daily`, `<prefix>rv_slow`,
 * `<prefix>trend_ratio`, `<prefix>variance_ratio`, `<prefix>vcr`) using zero-mean quadratic variation.
 * - `trend_ratio = rv_slow / rv_daily` (`> 1` trending, `~1` random walk, `< 1` mean-reverting)
 * - `variance_ratio = trend_ratio^2` (Lo-MacKinlay variance ratio)
 * - `vcr = max(r_1^2) / sum(r_1^2)` (Variance Contribution Ratio: `1/N` uniform, high = single-jump outlier)
 * Certified causal by `checkCausal()`.
 */
export const volRegime: {
  <F extends FrameLike, const K extends NumericKey<SchemaOfFrame<F>>, const Prefix extends string = "">(
    frame: F,
    opts: VolRegimeOptions<SchemaOfFrame<F>, K, Prefix>,
  ): SameFrame<F, VolRegimeSchema<SchemaOfFrame<F>, Prefix>>;
  <S extends Schema, const K extends NumericKey<S>, const Prefix extends string = "">(
    opts: VolRegimeOptions<S, K, Prefix>,
  ): FrameFn<S, VolRegimeSchema<S, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "qf.volRegime",
  "price on by orderBy rows step minPeriods annualize prefix",
  <
    S extends Schema,
    const K extends NumericKey<S>,
    const Prefix extends string = "",
  >(opts: VolRegimeOptions<S, K, Prefix>): FrameFn<S, VolRegimeSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.volRegime() takes an options record.");
    assertNoOnAndOrderBy("qf.volRegime", opts.on, opts.orderBy);
    const priceCol = ident(opts.price);
    const rows = opts.rows ?? 20;
    if (!Number.isSafeInteger(rows) || rows < 2) {
      fail("E-TYPE", `qf.volRegime({ rows }) must be an integer >= 2, got ${String(rows)}.`);
    }
    const step = opts.step ?? 5;
    if (!Number.isSafeInteger(step) || step < 2) {
      fail("E-TYPE", `qf.volRegime({ step }) must be an integer >= 2, got ${String(step)}.`);
    }
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.volRegime({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const prefix = requirePrefix(opts.prefix, "qf.volRegime");
    const rvDailyName = ident(`${prefix}rv_daily`);
    const rvSlowName = ident(`${prefix}rv_slow`);
    const trName = ident(`${prefix}trend_ratio`);
    const vrName = ident(`${prefix}variance_ratio`);
    const vcrName = ident(`${prefix}vcr`);

    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;

    const sR1 = "__qf_vr_r1";
    const sRk = "__qf_vr_rk";
    const sR1Sq = "__qf_vr_r1sq";
    const sRkSq = "__qf_vr_rksq";
    const sMean1 = "__qf_vr_m1";
    const sMeanK = "__qf_vr_mk";
    const sMax1 = "__qf_vr_max1";
    const sSum1 = "__qf_vr_sum1";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.volRegime");
      requireCol(frame, priceCol, { numeric: true, caller: "qf.volRegime", label: "price" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.volRegime", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "qf.volRegime", label: "on" });
      const u = frame.untyped();
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const shiftOpts = {
        ...(byList ? { by: byList } : {}),
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
      };
      const rollOpts = {
        rows,
        ...(byList ? { by: byList } : {}),
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
        ...(opts.minPeriods !== undefined ? { minPeriods: opts.minPeriods } : {}),
      };

      const out = u
        .assign((r) => {
          const px = r[priceCol]!.cast(t.Float64).nanToNull();
          const p1 = px.shift(1, shiftOpts);
          const pk = px.shift(step, shiftOpts);
          return {
            [sR1]: when([[p1.notNull().and(p1.gt(0)).and(px.notNull()).and(px.gt(0)), px.div(p1).ln()]], null),
            [sRk]: when([[pk.notNull().and(pk.gt(0)).and(px.notNull()).and(px.gt(0)), px.div(pk).ln()]], null),
          };
        })
        .assign((r) => {
          const r1 = r[sR1]!.cast(t.Float64);
          const rk = r[sRk]!.cast(t.Float64);
          return {
            [sR1Sq]: r1.mul(r1),
            [sRkSq]: rk.mul(rk),
          };
        })
        .assign((r) => {
          const r1sq = r[sR1Sq]!.cast(t.Float64);
          const rksq = r[sRkSq]!.cast(t.Float64);
          return {
            [sMean1]: r1sq.mean().roll(rollOpts as never),
            [sMeanK]: rksq.mean().roll(rollOpts as never),
            [sMax1]: r1sq.max().roll(rollOpts as never),
            [sSum1]: r1sq.sum().roll(rollOpts as never),
          };
        })
        .assign((r) => {
          const m1 = r[sMean1]!.cast(t.Float64);
          const mk = r[sMeanK]!.cast(t.Float64);
          const max1 = r[sMax1]!.cast(t.Float64);
          const sum1 = r[sSum1]!.cast(t.Float64);
          return {
            [rvDailyName]: when([[m1.notNull().and(m1.ge(0)), m1.mul(annualize).sqrt()]], null),
            [rvSlowName]: when([[mk.notNull().and(mk.ge(0)), mk.mul(annualize / step).sqrt()]], null),
            [vcrName]: when([[sum1.notNull().and(sum1.gt(0)).and(max1.notNull()), max1.div(sum1)]], null),
          };
        })
        .assign((r) => {
          const rvD = r[rvDailyName]!.cast(t.Float64);
          const rvS = r[rvSlowName]!.cast(t.Float64);
          return {
            [trName]: when([[rvD.notNull().and(rvD.gt(0)).and(rvS.notNull()), rvS.div(rvD)]], null),
          };
        })
        .assign((r) => {
          const tr = r[trName]!.cast(t.Float64);
          return {
            [vrName]: when([[tr.notNull(), tr.mul(tr)]], null),
          };
        })
        .drop(sR1, sRk, sR1Sq, sRkSq, sMean1, sMeanK, sMax1, sSum1);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([rvDailyName, nonAdditiveRole("Annualized daily realized volatility cannot be summed or averaged.")] as const),
          Object.freeze([rvSlowName, nonAdditiveRole("Annualized multi-step realized volatility cannot be summed or averaged.")] as const),
          Object.freeze([trName, nonAdditiveRole("Volatility trend ratio cannot be summed or averaged.")] as const),
          Object.freeze([vrName, nonAdditiveRole("Volatility variance ratio cannot be summed or averaged.")] as const),
          Object.freeze([vcrName, nonAdditiveRole("Variance concentration ratio cannot be summed or averaged.")] as const),
        ]),
      }).typed<VolRegimeSchema<S, Prefix>>();
    }) as FrameFn<S, VolRegimeSchema<S, Prefix>>;
  },
);

/**
 * Causal trailing Parkinson (1980) high-low range volatility estimator:
 * `sqrt((annualize / (4 * ln(2))) * mean(ln(high / low)^2))`.
 * Certified causal by `checkCausal()`.
 */
export const parkinsonVol: {
  <F extends FrameLike, const H extends NumericKey<SchemaOfFrame<F>>, const L extends NumericKey<SchemaOfFrame<F>>, const As extends string = "parkinson_vol">(
    frame: F,
    opts: ParkinsonVolOptions<SchemaOfFrame<F>, H, L, As>,
  ): SameFrame<F, ParkinsonVolSchema<SchemaOfFrame<F>, As>>;
  <S extends Schema, const H extends NumericKey<S>, const L extends NumericKey<S>, const As extends string = "parkinson_vol">(
    opts: ParkinsonVolOptions<S, H, L, As>,
  ): FrameFn<S, ParkinsonVolSchema<S, As>>;
} = /* @__PURE__ */ dualFrame(
  "qf.parkinsonVol",
  "high low on by orderBy window rows minPeriods annualize as",
  <
    S extends Schema,
    const H extends NumericKey<S>,
    const L extends NumericKey<S>,
    const As extends string = "parkinson_vol",
  >(
    opts: ParkinsonVolOptions<S, H, L, As>,
  ): FrameFn<S, ParkinsonVolSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.parkinsonVol() takes an options record.");
    rejectWindowAndRows(opts, "qf.parkinsonVol");
    assertNoOnAndOrderBy("qf.parkinsonVol", opts.on, opts.orderBy);
    const highCol = ident(opts.high);
    const lowCol = ident(opts.low);
    const outCol = ident(opts.as ?? "parkinson_vol");
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.parkinsonVol({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;

    const sHl = "__qf_pk_hl";
    const sHlSq = "__qf_pk_hlsq";
    const sMean = "__qf_pk_mean";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.parkinsonVol");
      requireCol(frame, highCol, { numeric: true, caller: "qf.parkinsonVol", label: "high" });
      requireCol(frame, lowCol, { numeric: true, caller: "qf.parkinsonVol", label: "low" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.parkinsonVol", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "qf.parkinsonVol", label: "on" });
      const u = frame.untyped();
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const rollOpts =
        opts.window !== undefined
          ? {
              window: opts.window,
              ...(onCol !== undefined ? { on: onCol } : {}),
              ...(byList ? { by: byList } : {}),
              ...(opts.minPeriods !== undefined ? { minPeriods: opts.minPeriods } : {}),
            }
          : {
              rows: opts.rows ?? 20,
              ...(byList ? { by: byList } : {}),
              ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
              ...(opts.minPeriods !== undefined ? { minPeriods: opts.minPeriods } : {}),
            };

      const out = u
        .assign((r) => {
          const h = r[highCol]!.cast(t.Float64).nanToNull();
          const l = r[lowCol]!.cast(t.Float64).nanToNull();
          return {
            [sHl]: when([[h.notNull().and(l.notNull()).and(h.gt(0)).and(l.gt(0)).and(h.ge(l)), h.div(l).ln()]], null),
          };
        })
        .assign((r) => {
          const hl = r[sHl]!.cast(t.Float64);
          return { [sHlSq]: hl.mul(hl) };
        })
        .assign((r) => ({
          [sMean]: r[sHlSq]!.cast(t.Float64).mean().roll(rollOpts as never),
        }))
        .assign((r) => {
          const m = r[sMean]!.cast(t.Float64);
          return {
            [outCol]: when([[m.notNull().and(m.ge(0)), m.mul(annualize / PARKINSON_DENOM).sqrt()]], null),
          };
        })
        .drop(sHl, sHlSq, sMean);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([outCol, nonAdditiveRole("Annualized Parkinson volatility cannot be summed or averaged.")] as const),
        ]),
      }).typed<ParkinsonVolSchema<S, As>>();
    }) as FrameFn<S, ParkinsonVolSchema<S, As>>;
  },
);

/**
 * Volatility / variance drag (`0.5 * vol^2`) and continuous-time geometric compound return (`meanReturn - 0.5 * vol^2`).
 */
export const volDrag: (opts: VolDragOptions) => VolDragResult = /* @__PURE__ */ takes(
  "qf.volDrag",
  "1 meanReturn vol",
  (opts: VolDragOptions): VolDragResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.volDrag() takes an options record.");
    const mu = asFloatExpr(opts.meanReturn, "meanReturn");
    const sigma = asFloatExpr(opts.vol, "vol");
    const drag = sigma.mul(sigma).mul(0.5) as unknown as QfFloatExpr;
    const geometricReturn = mu.sub(drag) as unknown as QfFloatExpr;
    return Object.freeze({ drag, geometricReturn });
  },
);

/**
 * Continuous-time Kelly sizing (`fullKelly = (expectedReturn - riskFree) / vol^2`), fractional/capped position
 * size (`fraction`), and expected geometric log-wealth growth rate (`rf + f * (mu - rf) - 0.5 * f^2 * vol^2`).
 */
export const kellyFraction: (opts: KellyOptions) => KellyResult = /* @__PURE__ */ takes(
  "qf.kellyFraction",
  "1 expectedReturn vol riskFree fraction maxLeverage",
  (opts: KellyOptions): KellyResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.kellyFraction() takes an options record.");
    const mu = asFloatExpr(opts.expectedReturn, "expectedReturn");
    const sigma = asFloatExpr(opts.vol, "vol");
    const rf = opts.riskFree !== undefined ? asFloatExpr(opts.riskFree, "riskFree") : (lit(0, t.Float64) as unknown as QfFloatExpr);
    const mult = opts.fraction !== undefined ? asFloatExpr(opts.fraction, "fraction") : (lit(1, t.Float64) as unknown as QfFloatExpr);
    const excess = mu.sub(rf) as unknown as QfFloatExpr;
    const varExpr = sigma.mul(sigma) as unknown as QfFloatExpr;
    const valid = sigma.gt(0);

    const fullKelly = when([[valid, excess.div(varExpr)]], null) as unknown as QfFloatExpr;
    const rawSized = excess.div(varExpr).mul(mult) as unknown as QfFloatExpr;
    let sizedInner = rawSized;
    let validSized = valid;
    if (opts.maxLeverage !== undefined) {
      const cap = asFloatExpr(opts.maxLeverage, "maxLeverage");
      sizedInner = clampExpr(rawSized, cap.neg() as unknown as QfFloatExpr, cap);
      validSized = valid.and(cap.ge(0));
    }
    const fraction = when([[validSized, sizedInner]], null) as unknown as QfFloatExpr;
    const growthInner = rf
      .add(sizedInner.mul(excess))
      .sub(sizedInner.mul(sizedInner).mul(varExpr).mul(0.5)) as unknown as QfFloatExpr;
    const expectedGrowth = when([[validSized, growthInner]], null) as unknown as QfFloatExpr;

    return Object.freeze({ fullKelly, fraction, expectedGrowth });
  },
);
