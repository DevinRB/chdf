import type {
  DynamicSchema,
  Frame,
  FrameFn,
  Schema,
} from "../../../spec/contracts.ts";
import type { FrameLike, SameFrame, SchemaOfFrame } from "../_types.ts";
import type {
  QfFloatExpr,
  BondYtmSchema,
  BondPriceOptions,
  BondMetrics,
  BondYtmOptions,
  ForwardRateOptions,
  CurveButterflyOptions,
  CurveButterflyResult,
  CarryRolldownOptions,
  CarryRolldownResult,
} from "./types.ts";
import { ident } from "../../classify.ts";
import { fail } from "../../errors.ts";
import { takes } from "../../takes.ts";
import { dualFrame } from "../_cols.ts";
import { asFloatExpr, nonAdditiveRole, withOptionalRoles } from "../_shared.ts";
import { lit, solveFixedBondYield, t, when } from "./helpers.ts";

// Fixed Income & Yield Curve (spec/financial-packs.md §3.1, decision 0124).

function bondParts(opts: BondPriceOptions) {
  if (!opts || typeof opts !== "object") fail("E-TYPE", "Bond pricing options must be an object.");
  const F = opts.face !== undefined ? asFloatExpr(opts.face, "face") : (lit(100, t.Float64) as unknown as QfFloatExpr);
  const c = asFloatExpr(opts.couponRate, "couponRate");
  const y = asFloatExpr(opts.yield, "yield");
  const m = opts.frequency !== undefined ? asFloatExpr(opts.frequency, "frequency") : (lit(2, t.Float64) as unknown as QfFloatExpr);
  const T = asFloatExpr(opts.maturity, "maturity");

  const N = m.mul(T) as unknown as QfFloatExpr;
  const r = y.div(m) as unknown as QfFloatExpr;
  const C = c.mul(F).div(m) as unknown as QfFloatExpr;
  const v = r.add(1) as unknown as QfFloatExpr;
  const valid = T.gt(0).and(F.gt(0)).and(m.gt(0)).and(v.gt(0));
  const nearZero = y.abs().lt(1e-10);

  const d = v.pow(N.neg()) as unknown as QfFloatExpr;
  const g = lit(1, t.Float64).sub(d).div(r) as unknown as QfFloatExpr;
  const regularPrice = C.mul(g).add(F.mul(d)) as unknown as QfFloatExpr;
  const zeroPrice = F.mul(c.mul(T).add(1)) as unknown as QfFloatExpr;

  const price = when(
    [
      [valid.and(nearZero), zeroPrice],
      [valid, regularPrice],
    ],
    null,
  ) as unknown as QfFloatExpr;

  // Analytical 1st & 2nd derivatives wrt yield y:
  // h(r) = (1 + r)^(-N), g(r) = (1 - h(r)) / r
  // h'(r) = -N * d / v, h''(r) = N * (N + 1) * d / v^2
  // g'(r) = (-h'(r) - g(r)) / r, g''(r) = (-h''(r) - 2 * g'(r)) / r
  const h1 = N.mul(d).div(v).neg() as unknown as QfFloatExpr;
  const h2 = N.mul(N.add(1)).mul(d).div(v.mul(v)) as unknown as QfFloatExpr;
  const g1 = h1.neg().sub(g).div(r) as unknown as QfFloatExpr;
  const g2 = h2.neg().sub(g1.mul(2)).div(r) as unknown as QfFloatExpr;

  const dPdyReg = C.mul(g1).add(F.mul(h1)).div(m) as unknown as QfFloatExpr;
  const dPdyZero = N.div(m).mul(C.mul(N.add(1).mul(0.5)).add(F)).neg() as unknown as QfFloatExpr;
  const dPdy = when(
    [
      [valid.and(nearZero), dPdyZero],
      [valid, dPdyReg],
    ],
    null,
  ) as unknown as QfFloatExpr;

  const d2Pdy2Reg = C.mul(g2).add(F.mul(h2)).div(m.mul(m)) as unknown as QfFloatExpr;
  const d2Pdy2Zero = N.mul(N.add(1)).div(m.mul(m)).mul(C.mul(N.add(2).div(3)).add(F)) as unknown as QfFloatExpr;

  return { F, c, y, m, T, N, r, C, v, valid, nearZero, regularPrice, zeroPrice, price, dPdyReg, dPdyZero, dPdy, d2Pdy2Reg, d2Pdy2Zero };
}

/**
 * Closed-form fixed-coupon bond clean (= dirty) price on coupon dates per face `face` (default `100`), annual coupon rate
 * `couponRate`, yield `yield`, coupon frequency `frequency` (default `2`), and `maturity` in years (`N = m * T`).
 * Assumes integer remaining coupon periods `N` (zero accrued interest); for fractional-period settlement between coupon
 * dates, discount explicit cash flows via `zSpread({ cashFlows })`.
 * Uses smooth limit `F * (1 + c * T)` when `|y| < 1e-10`; returns `NULL` if `T <= 0`, `face <= 0`, `frequency <= 0`, or `1 + y/m <= 0`.
 */
export const bondPrice: (opts: BondPriceOptions) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.bondPrice",
  "1 couponRate yield maturity face frequency",
  (opts: BondPriceOptions): QfFloatExpr => {
    return bondParts(opts).price;
  },
);

/**
 * Closed-form fixed-coupon bond price and analytical sensitivities (`price`, `macaulayDuration`,
 * `modifiedDuration`, `dv01`, `convexity`) consistent with `bondPrice()` and `qf.diff()`.
 * Assumes on-coupon-date settlement (`N = frequency * maturity` periods, zero accrued interest).
 */
export const bondMetrics: (opts: BondPriceOptions) => BondMetrics = /* @__PURE__ */ takes(
  "qf.bondMetrics",
  "1 couponRate yield maturity face frequency",
  (opts: BondPriceOptions): BondMetrics => {
    const p = bondParts(opts);
    const modDurZero = p.dPdyZero.neg().div(p.zeroPrice) as unknown as QfFloatExpr;
    const modDurReg = p.dPdyReg.neg().div(p.regularPrice) as unknown as QfFloatExpr;

    const modifiedDuration = when(
      [
        [p.valid.and(p.nearZero).and(p.zeroPrice.gt(0)), modDurZero],
        [p.valid.and(p.regularPrice.gt(0)), modDurReg],
      ],
      null,
    ) as unknown as QfFloatExpr;

    const macaulayDuration = when(
      [
        [p.valid.and(p.nearZero).and(p.zeroPrice.gt(0)), modDurZero],
        [p.valid.and(p.regularPrice.gt(0)), modDurReg.mul(p.v)],
      ],
      null,
    ) as unknown as QfFloatExpr;

    const dv01 = when(
      [
        [p.valid.and(p.nearZero), p.dPdyZero.neg().mul(1e-4)],
        [p.valid, p.dPdyReg.neg().mul(1e-4)],
      ],
      null,
    ) as unknown as QfFloatExpr;

    const convexity = when(
      [
        [p.valid.and(p.nearZero).and(p.zeroPrice.gt(0)), p.d2Pdy2Zero.div(p.zeroPrice)],
        [p.valid.and(p.regularPrice.gt(0)), p.d2Pdy2Reg.div(p.regularPrice)],
      ],
      null,
    ) as unknown as QfFloatExpr;

    return Object.freeze({
      price: p.price,
      macaulayDuration,
      modifiedDuration,
      dv01,
      convexity,
    });
  },
);

/**
 * Solve fixed-coupon bond Yield-to-Maturity (YTM) per row via staged safeguarded Newton-Raphson,
 * precomputing loop-invariant bond parameters once and evaluating `d = (1 + y/m)^(-N)` once per iteration.
 * Emits `<as>`, `<as>_residual`, and `<as>_converged` (default `as: "ytm"`, `iterations: 8`, bracket `[-0.99, 5.0]`, `nullOnNonConverged: true`).
 */
export const bondYtm: {
  <F extends FrameLike, const As extends string = "ytm">(
    frame: F,
    opts: BondYtmOptions<As>,
  ): SameFrame<F, BondYtmSchema<SchemaOfFrame<F>, As>>;
  <S extends Schema = DynamicSchema, const As extends string = "ytm">(
    opts: BondYtmOptions<As>,
  ): FrameFn<S, BondYtmSchema<S, As>>;
} = /* @__PURE__ */ dualFrame(
  "qf.bondYtm",
  "price couponRate maturity face frequency as initial min max iterations tolerance nullOnNonConverged",
  <
    S extends Schema = DynamicSchema,
    const As extends string = "ytm",
  >(opts: BondYtmOptions<As>): FrameFn<S, BondYtmSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.bondYtm() takes an options record.");
    const asCol = ident(opts.as ?? "ytm");
    const solver = solveFixedBondYield<S, BondYtmSchema<S, As>>({
      caller: "qf.bondYtm",
      price: opts.price,
      couponRate: opts.couponRate,
      maturity: opts.maturity,
      face: opts.face,
      frequency: opts.frequency,
      as: asCol,
      initial: opts.initial,
      min: opts.min ?? -0.99,
      max: opts.max ?? 5.0,
      iterations: opts.iterations ?? 8,
      tolerance: opts.tolerance ?? 1e-8,
      nullOnNonConverged: opts.nullOnNonConverged ?? true,
    });
    return ((frame: Frame<S>) =>
      withOptionalRoles(solver(frame).untyped(), {
        measures: Object.freeze([
          Object.freeze([asCol, nonAdditiveRole("Bond yield-to-maturity cannot be summed or naively averaged without duration/notional weighting.")] as const),
        ]),
      }).typed<BondYtmSchema<S, As>>()) as FrameFn<S, BondYtmSchema<S, As>>;
  },
);

/**
 * Implied forward interest rate between tenors `nearTime < farTime` from zero rates `nearRate` and `farRate`.
 * Supports `"continuous"` (default, alias `"linear"`) and `"annual"` (alias `"compound"`) compounding;
 * returns `NULL` when `farTime <= nearTime`, `nearTime < 0`, or (under `"annual"`/`"compound"`) `1 + rate <= 0`.
 */
export const forwardRate: (opts: ForwardRateOptions) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.forwardRate",
  "1 nearRate farRate nearTime farTime compounding",
  (opts: ForwardRateOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.forwardRate() takes an options record.");
    const r1 = asFloatExpr(opts.nearRate, "nearRate");
    const r2 = asFloatExpr(opts.farRate, "farRate");
    const t1 = asFloatExpr(opts.nearTime, "nearTime");
    const t2 = asFloatExpr(opts.farTime, "farTime");
    const compounding = opts.compounding ?? "continuous";
    if (
      compounding !== "continuous" &&
      compounding !== "linear" &&
      compounding !== "annual" &&
      compounding !== "compound"
    ) {
      fail(
        "E-TYPE",
        `qf.forwardRate({ compounding }) must be "continuous", "linear", "annual", or "compound", got ${JSON.stringify(compounding)}.`,
      );
    }
    const dt = t2.sub(t1) as unknown as QfFloatExpr;
    const safeDt = when([[dt.gt(0), dt]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    if (compounding === "continuous" || compounding === "linear") {
      const valid = dt.gt(0).and(t1.ge(0)).and(r1.notNull()).and(r2.notNull());
      return when([[valid, r2.mul(t2).sub(r1.mul(t1)).div(safeDt)]], null) as unknown as QfFloatExpr;
    }
    const base1 = r1.add(1) as unknown as QfFloatExpr;
    const base2 = r2.add(1) as unknown as QfFloatExpr;
    const valid = dt.gt(0).and(t1.ge(0)).and(base1.gt(0)).and(base2.gt(0));
    const safeBase1 = when([[base1.gt(0), base1]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const safeBase2 = when([[base2.gt(0), base2]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const ratio = safeBase2.pow(t2).div(safeBase1.pow(t1)) as unknown as QfFloatExpr;
    const annualFwd = ratio.pow(lit(1, t.Float64).div(safeDt)).sub(1) as unknown as QfFloatExpr;
    return when([[valid, annualFwd]], null) as unknown as QfFloatExpr;
  },
);

/**
 * Yield curve slope (`long - short`) and butterfly spread (canonical rates-desk name; `curveButterfly` is an alias):
 * - `convention: "belly"` (default, rates-desk 2s5s10s convention): `(shortWeight + longWeight) * belly - (shortWeight * short + longWeight * long)` (`2 * belly - (short + long)` for default weights `1, 1`).
 * - `convention: "wings"` (futures-curve convention): `(shortWeight * short + longWeight * long) - (shortWeight + longWeight) * belly` (`short - 2 * belly + long` for default weights `1, 1`).
 */
export const yieldButterfly: (opts: CurveButterflyOptions) => CurveButterflyResult = /* @__PURE__ */ takes(
  "qf.yieldButterfly",
  "1 short belly long shortWeight longWeight convention",
  (opts: CurveButterflyOptions): CurveButterflyResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.yieldButterfly() takes an options record.");
    const convention = opts.convention ?? "belly";
    if (convention !== "belly" && convention !== "wings") {
      fail("E-TYPE", `qf.yieldButterfly({ convention }) must be "belly" or "wings", got ${JSON.stringify(convention)}.`);
    }
    const shortY = asFloatExpr(opts.short, "short");
    const bellyY = asFloatExpr(opts.belly, "belly");
    const longY = asFloatExpr(opts.long, "long");
    const wShort = opts.shortWeight !== undefined ? asFloatExpr(opts.shortWeight, "shortWeight") : (lit(1, t.Float64) as unknown as QfFloatExpr);
    const wLong = opts.longWeight !== undefined ? asFloatExpr(opts.longWeight, "longWeight") : (lit(1, t.Float64) as unknown as QfFloatExpr);
    const slope = longY.sub(shortY) as unknown as QfFloatExpr;
    const bellyLeg = wShort.add(wLong).mul(bellyY) as unknown as QfFloatExpr;
    const wingsLeg = wShort.mul(shortY).add(wLong.mul(longY)) as unknown as QfFloatExpr;
    const butterfly = (convention === "belly" ? bellyLeg.sub(wingsLeg) : wingsLeg.sub(bellyLeg)) as unknown as QfFloatExpr;
    return Object.freeze({ slope, butterfly });
  },
);

/**
 * Rates-desk yield-curve butterfly spread (preferred domain-qualified alias: `yieldButterfly()`):
 * computes `{ slope, butterfly }` from `{ short, belly, long }` defaulting to `convention: "belly"`
 * (`2 * belly - (short + long)`), or `convention: "wings"` (`short - 2 * belly + long`).
 * Note: `@chdf/chdf/packs/futures` also exports a futures-curve `curveButterfly` (alias of
 * `futures.futuresButterfly`) taking `{ front, belly, back }` and defaulting to `"wings"`.
 */
export const curveButterfly: (opts: CurveButterflyOptions) => CurveButterflyResult = yieldButterfly;

/**
 * Single-horizon fixed-income carry & rolldown return decomposition assuming an unchanged yield curve over `dt`:
 * `carry = (yield - financingRate) * dt`, `rolldown = -modifiedDuration * (rolledYield - yield)`, `total = carry + rolldown`.
 */
export const carryRolldown: (opts: CarryRolldownOptions) => CarryRolldownResult = /* @__PURE__ */ takes(
  "qf.carryRolldown",
  "1 yield financingRate modifiedDuration rolledYield dt",
  (opts: CarryRolldownOptions): CarryRolldownResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.carryRolldown() takes an options record.");
    const y = asFloatExpr(opts.yield, "yield");
    const fin = asFloatExpr(opts.financingRate, "financingRate");
    const modDur = asFloatExpr(opts.modifiedDuration, "modifiedDuration");
    const rolledY = asFloatExpr(opts.rolledYield, "rolledYield");
    const dt = asFloatExpr(opts.dt, "dt");
    const carry = y.sub(fin).mul(dt) as unknown as QfFloatExpr;
    const rolldown = modDur.neg().mul(rolledY.sub(y)) as unknown as QfFloatExpr;
    const total = carry.add(rolldown) as unknown as QfFloatExpr;
    return Object.freeze({ carry, rolldown, total });
  },
);
