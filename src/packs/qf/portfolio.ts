import type {
  Agg,
  DynamicSchema,
  Frame,
  FrameFn,
  NumericKey,
  Schema,
  TFloat,
} from "../../../spec/contracts.ts";
import type { EntityKeysOfFrame, FrameLike, SameFrame, SchemaOfFrame } from "../_types.ts";
import type {
  BrinsonAttributionOptions,
  BrinsonAttributionSchema,
  CalmarOptions,
  InformationRatioOptions,
  PeriodReturnsOptions,
  PeriodReturnsSchema,
  PortfolioExposureOptions,
  PortfolioExposureSchema,
  QfFloatExpr,
  RollingBetaOptions,
  RollingBetaSchema,
  RollingSharpeOptions,
  RollingSharpeSchema,
  RollingSortinoOptions,
  RollingSortinoSchema,
  SortinoOptions,
  VolTargetWeightsOptions,
  VolTargetWeightsSchema,
} from "./types.ts";
import { ident } from "../../classify.ts";
import { fail } from "../../errors.ts";
import { takes } from "../../takes.ts";
import { dualFrame, requireCol, requireFrame, requirePrefix } from "../_cols.ts";
import {
  additiveRole,
  asFloatExpr,
  assertNoOnAndOrderBy,
  byListOf,
  nonAdditiveRole,
  nonInferredEntityKeys,
  periodEndDateExpr,
  requireTemporalCol,
  requireTz,
  resolveByRole,
  resolveOrderSpec,
  resolvePackOrder,
  resolveTimeAlias,
  resolveTimeCol,
  safeRoles,
  sortBySpecs,
  withOptionalRoles,
} from "../_shared.ts";
import { aggGuard, asc, count, lit, orderTimeCol, rejectWindowAndRows, t, when } from "./helpers.ts";
import { realizedVol } from "./microstructure.ts";

// Portfolio & Risk Parity (spec/financial-packs.md §3.3, decision 0124).

/**
 * Causal rolling inverse-volatility / risk-budget portfolio weights across assets partitioned by date:
 * computes trailing volatility per asset from either `price` (via `realizedVol`) or pre-computed periodic `returns`,
 * raw weight `budget / vol`, single-scan same-timestamp cross-sectional normalization `raw / sum(raw).over({ by: [timeCol] })`,
 * optional target-volatility leverage scaling (`port_vol`, `leverage`, `scaled_weight`), and optional `lagWeights`
 * causal shift (e.g. `lagWeights: 1` for end-of-bar execution weights applied to next-bar returns).
 * Certified causal by `checkCausal()`.
 */
export const volTargetWeights: {
  <
    F extends FrameLike,
    const K extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const Prefix extends string = "",
    const TargetVol extends number | undefined = undefined,
  >(
    frame: F,
    opts: VolTargetWeightsOptions<SchemaOfFrame<F>, K, Prefix, TargetVol>,
  ): SameFrame<F, VolTargetWeightsSchema<SchemaOfFrame<F>, Prefix, TargetVol>>;
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
    const TargetVol extends number | undefined = undefined,
  >(
    opts: VolTargetWeightsOptions<S, K, Prefix, TargetVol>,
  ): FrameFn<S, VolTargetWeightsSchema<S, Prefix, TargetVol>>;
} = /* @__PURE__ */ dualFrame(
  "qf.volTargetWeights",
  "price returns by on orderBy window rows minPeriods annualize ddof method zeroMean budget targetVol maxLeverage lagWeights prefix",
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
    const TargetVol extends number | undefined = undefined,
  >(
    opts: VolTargetWeightsOptions<S, K, Prefix, TargetVol>,
  ): FrameFn<S, VolTargetWeightsSchema<S, Prefix, TargetVol>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.volTargetWeights() takes an options record.");
    rejectWindowAndRows(opts, "qf.volTargetWeights");
    assertNoOnAndOrderBy("qf.volTargetWeights", opts.on, opts.orderBy);
    const hasPrice = opts.price !== undefined;
    const hasReturns = opts.returns !== undefined;
    if (hasPrice === hasReturns) {
      fail("E-TYPE", "qf.volTargetWeights() requires exactly one of `price` or `returns`.");
    }
    const priceCol = hasPrice ? ident(opts.price!) : undefined;
    const returnsCol = hasReturns ? ident(opts.returns!) : undefined;
    if (hasReturns && opts.method !== undefined) {
      fail("E-TYPE", "qf.volTargetWeights({ method }) only applies with `price`, not `returns`.");
    }
    const explicitBy = opts.by !== undefined ? byListOf(opts.by as string | readonly string[]) : undefined;
    if (explicitBy !== undefined && explicitBy.length === 0) {
      fail("E-TYPE", "qf.volTargetWeights({ by }) requires at least one asset partition column.");
    }
    const budgetCol = opts.budget !== undefined ? ident(opts.budget) : undefined;
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.volTargetWeights({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const zeroMean = opts.zeroMean ?? false;
    if (typeof zeroMean !== "boolean") {
      fail("E-TYPE", `qf.volTargetWeights({ zeroMean }) must be a boolean, got ${typeof zeroMean}.`);
    }
    const targetVol = opts.targetVol;
    if (targetVol !== undefined && (typeof targetVol !== "number" || !Number.isFinite(targetVol) || targetVol <= 0)) {
      fail("E-TYPE", `qf.volTargetWeights({ targetVol }) must be a positive finite number, got ${String(targetVol)}.`);
    }
    const maxLeverage = opts.maxLeverage;
    if (maxLeverage !== undefined && (typeof maxLeverage !== "number" || !Number.isFinite(maxLeverage) || maxLeverage <= 0)) {
      fail("E-TYPE", `qf.volTargetWeights({ maxLeverage }) must be a positive finite number, got ${String(maxLeverage)}.`);
    }
    const lagWeights = opts.lagWeights ?? 0;
    if (!Number.isSafeInteger(lagWeights) || lagWeights < 0) {
      fail("E-TYPE", `qf.volTargetWeights({ lagWeights }) must be a non-negative integer, got ${String(lagWeights)}.`);
    }

    const prefix = requirePrefix(opts.prefix, "qf.volTargetWeights");
    const volCol = ident(`${prefix}vol`);
    const rawCol = ident(`${prefix}raw_weight`);
    const weightCol = ident(`${prefix}weight`);
    const portVolCol = ident(`${prefix}port_vol`);
    const levCol = ident(`${prefix}leverage`);
    const scaledCol = ident(`${prefix}scaled_weight`);

    const sSumRaw = "__qf_vt_sum_raw";
    const sBudgetSq = "__qf_vt_bsq";
    const sSumBudgetSq = "__qf_vt_sum_bsq";
    const sRetClean = "__qf_vt_ret";
    const sRetSq = "__qf_vt_retsq";
    const sMeanSq = "__qf_vt_msq";

    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.volTargetWeights");
      const byList = explicitBy ?? nonInferredEntityKeys(frame) ?? [];
      if (byList.length === 0) {
        fail("E-TYPE", "qf.volTargetWeights({ by }) requires at least one asset partition column (or declared entityKeys role).");
      }
      const timeCol = orderTimeCol(opts.orderBy, onCol, "qf.volTargetWeights()", frame);
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol, timeCol);
      if (priceCol !== undefined) {
        requireCol(frame, priceCol, { numeric: true, caller: "qf.volTargetWeights", label: "price" });
      } else {
        requireCol(frame, returnsCol!, { numeric: true, caller: "qf.volTargetWeights", label: "returns" });
      }
      for (const c of byList) requireCol(frame, c, { caller: "qf.volTargetWeights", label: "by" });
      requireCol(frame, timeCol, { caller: "qf.volTargetWeights", label: opts.on !== undefined ? "on" : "orderBy" });
      if (budgetCol !== undefined) requireCol(frame, budgetCol, { numeric: true, caller: "qf.volTargetWeights", label: "budget" });
      let u: Frame<DynamicSchema> = frame.untyped();
      const curRoles = safeRoles(u);
      const existingEt = curRoles?.roles.eventTime;
      if (existingEt === undefined || (existingEt === timeCol && curRoles?.inferred.includes("eventTime"))) {
        u = withOptionalRoles(u, { eventTime: timeCol });
      }

      let withVol: Frame<DynamicSchema>;
      if (priceCol !== undefined) {
        withVol = u.pipe(
          realizedVol({
            price: priceCol,
            by: byList,
            ...(opts.on !== undefined ? { on: opts.on as string } : {}),
            ...(opts.orderBy !== undefined ? { orderBy: opts.orderBy } : {}),
            ...(opts.window !== undefined ? { window: opts.window } : { rows: opts.rows ?? 20 }),
            ...(opts.minPeriods !== undefined ? { minPeriods: opts.minPeriods } : {}),
            ...(opts.annualize !== undefined ? { annualize: opts.annualize } : {}),
            ...(opts.ddof !== undefined ? { ddof: opts.ddof } : {}),
            ...(opts.method !== undefined ? { method: opts.method } : {}),
            ...(opts.zeroMean !== undefined ? { zeroMean: opts.zeroMean } : {}),
            as: volCol,
          }),
        );
      } else {
        const scale = Math.sqrt(annualize);
        const rows = opts.window === undefined ? (opts.rows ?? 20) : undefined;
        const minPeriods = opts.minPeriods ?? (rows !== undefined && rows < 2 ? 1 : 2);
        const rollOpts =
          opts.window !== undefined
            ? {
                window: opts.window,
                ...(opts.on ? { on: ident(opts.on as string) } : { on: timeCol }),
                by: byList,
                minPeriods,
              }
            : {
                rows: rows!,
                by: byList,
                orderBy: orderSpec,
                minPeriods,
              };
        const withRet = u.assign((r) => ({
          [sRetClean]: r[returnsCol!]!.cast(t.Float64).nanToNull(),
        }));
        withVol = zeroMean
          ? withRet
              .assign((r) => {
                const ret = r[sRetClean]!.cast(t.Float64);
                return { [sRetSq]: ret.mul(ret) };
              })
              .assign((r) => ({
                [sMeanSq]: r[sRetSq]!.cast(t.Float64).mean().roll(rollOpts as never),
              }))
              .assign((r) => {
                const m = r[sMeanSq]!.cast(t.Float64);
                return {
                  [volCol]: when([[m.notNull().and(m.ge(0)), m.sqrt().mul(scale)]], null),
                };
              })
              .drop(sRetClean, sRetSq, sMeanSq)
          : withRet
              .assign((r) => ({
                [volCol]: r[sRetClean]!.cast(t.Float64).std({ ddof: opts.ddof ?? 1 }).roll(rollOpts as never).mul(scale),
              }))
              .drop(sRetClean);
      }

      const withRaw = withVol.assign((r) => {
        const v = r[volCol]!.cast(t.Float64);
        const b = budgetCol !== undefined ? r[budgetCol]!.cast(t.Float64).nanToNull() : (lit(1, t.Float64) as unknown as QfFloatExpr);
        const valid = v.notNull().and(v.gt(0)).and(b.notNull()).and(b.gt(0));
        const raw = when([[valid, b.div(v)]], null);
        return targetVol !== undefined
          ? { [rawCol]: raw, [sBudgetSq]: when([[valid, b.mul(b)]], null) }
          : { [rawCol]: raw };
      });

      // Single-scan same-timestamp cross-sectional normalization: partitioned on `eventTime` (`timeCol`) so `checkCausal()` certifies zero lookahead and zero `A-CTE-RESCAN`.
      const withSums = withRaw.assign((r) => ({
        [sSumRaw]: r[rawCol]!.cast(t.Float64).sum().over({ by: [timeCol] }),
        ...(targetVol !== undefined ? { [sSumBudgetSq]: r[sBudgetSq]!.cast(t.Float64).sum().over({ by: [timeCol] }) } : {}),
      }));

      const shiftScope = { by: byList, orderBy: orderSpec };

      if (targetVol === undefined) {
        let out = withSums
          .assign((r) => {
            const raw = r[rawCol]!.cast(t.Float64);
            const sumRaw = r[sSumRaw]!.cast(t.Float64);
            return {
              [weightCol]: when([[raw.notNull().and(sumRaw.notNull()).and(sumRaw.gt(0)), raw.div(sumRaw)]], null),
            };
          })
          .drop(sSumRaw);
        if (lagWeights > 0) {
          out = out.assign((r) => ({
            [weightCol]: r[weightCol]!.cast(t.Float64).shift(lagWeights, shiftScope as never),
          }));
        }
        return withOptionalRoles(out, {
          measures: Object.freeze([
            Object.freeze([volCol, nonAdditiveRole("Annualized asset volatility cannot be summed or averaged.")] as const),
            Object.freeze([rawCol, nonAdditiveRole("Inverse-volatility raw weight cannot be summed or averaged across dates.")] as const),
            Object.freeze([weightCol, nonAdditiveRole("Portfolio weight cannot be summed across dates or averaged without weighting.")] as const),
          ]),
        }).typed<VolTargetWeightsSchema<S, Prefix, TargetVol>>();
      }

      let out = withSums
        .assign((r) => {
          const raw = r[rawCol]!.cast(t.Float64);
          const sumRaw = r[sSumRaw]!.cast(t.Float64);
          const sumBsq = r[sSumBudgetSq]!.cast(t.Float64);
          const validW = raw.notNull().and(sumRaw.notNull()).and(sumRaw.gt(0));
          const validP = validW.and(sumBsq.notNull()).and(sumBsq.gt(0));
          const portVol = when([[validP, sumBsq.sqrt().div(sumRaw)]], null);
          return {
            [weightCol]: when([[validW, raw.div(sumRaw)]], null),
            [portVolCol]: portVol,
          };
        })
        .assign((r) => {
          const pv = r[portVolCol]!.cast(t.Float64);
          const rawLev = lit(targetVol, t.Float64).div(pv) as unknown as QfFloatExpr;
          const levInner =
            maxLeverage !== undefined
              ? (when([[rawLev.gt(maxLeverage), lit(maxLeverage, t.Float64)]], rawLev) as unknown as QfFloatExpr)
              : rawLev;
          return {
            [levCol]: when([[pv.notNull().and(pv.gt(0)), levInner]], null),
          };
        })
        .assign((r) => {
          const w = r[weightCol]!.cast(t.Float64);
          const lev = r[levCol]!.cast(t.Float64);
          return {
            [scaledCol]: when([[w.notNull().and(lev.notNull()), w.mul(lev)]], null),
          };
        })
        .drop(sSumRaw, sBudgetSq, sSumBudgetSq);

      if (lagWeights > 0) {
        out = out.assign((r) => ({
          [weightCol]: r[weightCol]!.cast(t.Float64).shift(lagWeights, shiftScope as never),
          [levCol]: r[levCol]!.cast(t.Float64).shift(lagWeights, shiftScope as never),
          [scaledCol]: r[scaledCol]!.cast(t.Float64).shift(lagWeights, shiftScope as never),
        }));
      }
      return withOptionalRoles(out, {
        assumptions: Object.freeze([
          "qf.volTargetWeights: diagonal (zero-correlation) portfolio volatility proxy used for targetVol scaling",
        ]),
        measures: Object.freeze([
          Object.freeze([volCol, nonAdditiveRole("Annualized asset volatility cannot be summed or averaged.")] as const),
          Object.freeze([rawCol, nonAdditiveRole("Inverse-volatility raw weight cannot be summed or averaged across dates.")] as const),
          Object.freeze([weightCol, nonAdditiveRole("Portfolio weight cannot be summed across dates or averaged without weighting.")] as const),
          Object.freeze([portVolCol, nonAdditiveRole("Portfolio volatility cannot be summed or averaged.")] as const),
          Object.freeze([levCol, nonAdditiveRole("Target-volatility leverage factor cannot be summed or averaged.")] as const),
          Object.freeze([scaledCol, nonAdditiveRole("Leverage-scaled portfolio weight cannot be summed across dates.")] as const),
        ]),
      }).typed<VolTargetWeightsSchema<S, Prefix, TargetVol>>();
    }) as FrameFn<S, VolTargetWeightsSchema<S, Prefix, TargetVol>>;
  },
);

/**
 * Causal trailing window OLS regression of `assetReturn` against `factorReturn` over `rows` (or time `window`):
 * emits `<prefix>beta = Cov(r_a, r_f) / Var(r_f)`, `<prefix>alpha = mean(r_a) - beta * mean(r_f)`, and
 * `<prefix>residual = assetReturn - beta * factorReturn`. Pure core IR (zero opaque calls); certified causal by `checkCausal()`.
 */
export const rollingBeta: {
  <
    Fr extends FrameLike,
    const A extends NumericKey<SchemaOfFrame<Fr>> = NumericKey<SchemaOfFrame<Fr>>,
    const F extends NumericKey<SchemaOfFrame<Fr>> = NumericKey<SchemaOfFrame<Fr>>,
    const Prefix extends string = "",
  >(
    frame: Fr,
    opts: RollingBetaOptions<SchemaOfFrame<Fr>, A, F, Prefix>,
  ): SameFrame<Fr, RollingBetaSchema<SchemaOfFrame<Fr>, Prefix>>;
  <
    S extends Schema = DynamicSchema,
    const A extends NumericKey<S> = NumericKey<S>,
    const F extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
  >(
    opts: RollingBetaOptions<S, A, F, Prefix>,
  ): FrameFn<S, RollingBetaSchema<S, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "qf.rollingBeta",
  "assetReturn factorReturn on by orderBy window rows minPeriods prefix",
  <
    S extends Schema = DynamicSchema,
    const A extends NumericKey<S> = NumericKey<S>,
    const F extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
  >(
    opts: RollingBetaOptions<S, A, F, Prefix>,
  ): FrameFn<S, RollingBetaSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.rollingBeta() takes an options record.");
    rejectWindowAndRows(opts, "qf.rollingBeta");
    assertNoOnAndOrderBy("qf.rollingBeta", opts.on, opts.orderBy);
    const assetCol = ident(opts.assetReturn);
    const factorCol = ident(opts.factorReturn);
    const minPeriods = opts.minPeriods ?? 2;
    if (!Number.isSafeInteger(minPeriods) || minPeriods < 2) {
      fail("E-TYPE", `qf.rollingBeta({ minPeriods }) must be an integer >= 2, got ${String(minPeriods)}.`);
    }
    const prefix = requirePrefix(opts.prefix, "qf.rollingBeta");
    const betaCol = ident(`${prefix}beta`);
    const alphaCol = ident(`${prefix}alpha`);
    const residCol = ident(`${prefix}residual`);
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;

    const sX = "__qf_rb_x";
    const sY = "__qf_rb_y";
    const sMeanX = "__qf_rb_mx";
    const sMeanY = "__qf_rb_my";
    const sCov = "__qf_rb_cov";
    const sVarX = "__qf_rb_vx";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.rollingBeta");
      requireCol(frame, assetCol, { numeric: true, caller: "qf.rollingBeta", label: "assetReturn" });
      requireCol(frame, factorCol, { numeric: true, caller: "qf.rollingBeta", label: "factorReturn" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.rollingBeta", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "qf.rollingBeta", label: "on" });
      const u = frame.untyped();
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const rollOpts =
        opts.window !== undefined
          ? {
              window: opts.window,
              ...(onCol !== undefined ? { on: onCol } : {}),
              ...(byList ? { by: byList } : {}),
              minPeriods,
            }
          : {
              rows: opts.rows ?? 20,
              ...(byList ? { by: byList } : {}),
              ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
              minPeriods,
            };

      const out = u
        .assign((r) => {
          const y = r[assetCol]!.cast(t.Float64).nanToNull();
          const x = r[factorCol]!.cast(t.Float64).nanToNull();
          const valid = x.notNull().and(y.notNull());
          return {
            [sX]: when([[valid, x]], null),
            [sY]: when([[valid, y]], null),
          };
        })
        .assign((r) => ({
          [sMeanX]: r[sX]!.cast(t.Float64).mean().roll(rollOpts as never),
          [sMeanY]: r[sY]!.cast(t.Float64).mean().roll(rollOpts as never),
          [sCov]: r[sY]!.cast(t.Float64).cov(r[sX]!.cast(t.Float64), { ddof: 0 }).roll(rollOpts as never),
          [sVarX]: r[sX]!.cast(t.Float64).var({ ddof: 0 }).roll(rollOpts as never),
        }))
        .assign((r) => {
          const mx = r[sMeanX]!.cast(t.Float64);
          const my = r[sMeanY]!.cast(t.Float64);
          const cov = r[sCov]!.cast(t.Float64);
          const vx = r[sVarX]!.cast(t.Float64);
          const rawBeta = cov.div(vx);
          const ok = vx
            .notNull()
            .and(cov.notNull())
            .and(mx.notNull())
            .and(my.notNull())
            .and(vx.isFinite())
            .and(cov.isFinite())
            .and(mx.isFinite())
            .and(my.isFinite())
            .and(vx.gt(0))
            .and(vx.sqrt().gt(mx.abs().mul(1e-14)))
            .and(rawBeta.isFinite());
          return {
            [betaCol]: when(ok, rawBeta, null),
          };
        })
        .assign((r) => {
          const mx = r[sMeanX]!.cast(t.Float64);
          const my = r[sMeanY]!.cast(t.Float64);
          const beta = r[betaCol]!.cast(t.Float64);
          const y = r[assetCol]!.cast(t.Float64).nanToNull();
          const x = r[factorCol]!.cast(t.Float64).nanToNull();
          return {
            [alphaCol]: when([[beta.notNull(), my.sub(beta.mul(mx))]], null),
            [residCol]: when([[beta.notNull().and(x.notNull()).and(y.notNull()), y.sub(beta.mul(x))]], null),
          };
        })
        .drop(sX, sY, sMeanX, sMeanY, sCov, sVarX);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([betaCol, nonAdditiveRole("Rolling OLS beta cannot be summed or averaged across assets or dates.")] as const),
          Object.freeze([alphaCol, nonAdditiveRole("Rolling OLS alpha cannot be summed or averaged across assets or dates.")] as const),
        ]),
      }).typed<RollingBetaSchema<S, Prefix>>();
    }) as FrameFn<S, RollingBetaSchema<S, Prefix>>;
  },
);

/**
 * Annualized Sortino ratio aggregate reduction: `(mean(r) - rf) / sqrt(mean(min(0, r - mar)^2)) * sqrt(annualize)`.
 * When `mar` is omitted it defaults to `riskFree`, matching standard/empyrical Sortino when only `riskFree` is given;
 * an explicit `mar` overrides the downside threshold independently of `riskFree`. Both rates are per-period scalars.
 * Returns `NULL` (never `±Inf`/`NaN`) when downside deviation is zero or non-finite, or no non-NaN return exists.
 * NaN returns are treated as missing (skipped), like `skewness`/`cagr`.
 */
export const sortino: (opts: SortinoOptions) => Agg<TFloat, true> = /* @__PURE__ */ takes(
  "qf.sortino",
  "1 returns riskFree mar annualize",
  (opts: SortinoOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.sortino() takes an options record.");
    const ret = asFloatExpr(opts.returns, "returns").nanToNull() as unknown as QfFloatExpr;
    const rf = opts.riskFree ?? 0;
    if (typeof rf !== "number" || !Number.isFinite(rf)) fail("E-TYPE", "qf.sortino({ riskFree }) must be a finite number.");
    const mar = opts.mar ?? rf;
    if (typeof mar !== "number" || !Number.isFinite(mar)) fail("E-TYPE", "qf.sortino({ mar }) must be a finite number.");
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", "qf.sortino({ annualize }) must be a positive finite number.");
    }
    const scale = Math.sqrt(annualize);
    const excessMean = rf === 0 ? ret.mean() : ret.mean().sub(rf);
    const marDiff = mar === 0 ? ret : (ret.sub(mar) as unknown as QfFloatExpr);
    const downside = when(
      [
        [marDiff.lt(0), marDiff],
        [marDiff.notNull(), lit(0, t.Float64)],
      ],
      null,
    ) as unknown as QfFloatExpr;
    const downsideDev = downside.mul(downside).mean().pow(0.5);
    return aggGuard(downsideDev.gt(0).and(downsideDev.isFinite()), excessMean.div(downsideDev).mul(scale));
  },
);

/**
 * Annualized Calmar ratio aggregate reduction:
 * - `method: "cagr"` (default, matching `empyrical.calmar_ratio`): `(exp(mean(ln(1 + r)) * annualize) - 1) / abs(min(drawdown))`
 * - `method: "arithmetic"`: `(mean(r) * annualize) / abs(min(drawdown))`
 * Returns `NULL` (never `±Inf`/`NaN`) if no negative drawdown occurred (`min(drawdown) >= 0`), any return causes
 * `1 + r <= 0` in `"cagr"` mode, the result or drawdown is non-finite, or no non-NaN return exists.
 */
export const calmar: (opts: CalmarOptions) => Agg<TFloat, true> = /* @__PURE__ */ takes(
  "qf.calmar",
  "1 returns drawdown annualize method",
  (opts: CalmarOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.calmar() takes an options record.");
    const method = opts.method ?? "cagr";
    if (method !== "cagr" && method !== "arithmetic") {
      fail("E-TYPE", `qf.calmar({ method }) must be "cagr" or "arithmetic", got ${JSON.stringify(method)}.`);
    }
    const ret = asFloatExpr(opts.returns, "returns").nanToNull() as unknown as QfFloatExpr;
    const dd = asFloatExpr(opts.drawdown, "drawdown").nanToNull() as unknown as QfFloatExpr;
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", "qf.calmar({ annualize }) must be a positive finite number.");
    }
    const maxDdMag = dd.min().where(dd.lt(0)).neg();
    if (method === "arithmetic") {
      const annReturn = ret.mean().mul(annualize);
      return aggGuard(maxDdMag.gt(0).and(maxDdMag.isFinite()), annReturn.div(maxDdMag));
    }
    const onePlus = ret.add(1) as unknown as QfFloatExpr;
    const validRow = ret.notNull().and(onePlus.gt(0));
    const safeGross = when(validRow, onePlus, lit(1, t.Float64)) as unknown as QfFloatExpr;
    const logGross = when(validRow, safeGross.ln(), null) as unknown as QfFloatExpr;
    const bad = count().where(ret.notNull().and(onePlus.le(0)));
    const annReturn = logGross.mean().mul(annualize).exp().sub(1);
    return aggGuard(maxDdMag.gt(0).and(maxDdMag.isFinite()).and(bad.eq(0)), annReturn.div(maxDdMag));
  },
);

/**
 * Annualized Information Ratio aggregate reduction: `(mean(r - benchmark) / std(r - benchmark)) * sqrt(annualize)`.
 * Returns `NULL` (never `±Inf`/`NaN`) when the tracking error `std(r - benchmark)` is zero or undefined (fewer than
 * `ddof + 1` paired observations). NaN returns/benchmarks are treated as missing, so a pair containing NaN is skipped.
 */
export const informationRatio: (opts: InformationRatioOptions) => Agg<TFloat, true> = /* @__PURE__ */ takes(
  "qf.informationRatio",
  "1 returns benchmark annualize ddof",
  (opts: InformationRatioOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.informationRatio() takes an options record.");
    const ret = asFloatExpr(opts.returns, "returns").nanToNull() as unknown as QfFloatExpr;
    const bench = asFloatExpr(opts.benchmark, "benchmark").nanToNull() as unknown as QfFloatExpr;
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", "qf.informationRatio({ annualize }) must be a positive finite number.");
    }
    const active = ret.sub(bench) as unknown as QfFloatExpr;
    const te = active.std({ ddof: opts.ddof ?? 1 });
    return aggGuard(te.gt(0), active.mean().div(te).mul(Math.sqrt(annualize)));
  },
);

/**
 * Causal trailing annualized Sharpe ratio over periodic `returns`:
 * `((mean(r) - riskFree) / std(r)) * sqrt(annualize)` over `rows` (default `20`) or time `window`.
 * Emits `NULL` (never `±Inf`/`NaN`) when `std <= 0`, fewer than `minPeriods` valid observations exist,
 * or non-finite values occur. Certified causal by `checkCausal()`.
 */
export const rollingSharpe: {
  <
    F extends FrameLike,
    const K extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const As extends string = "rolling_sharpe",
  >(
    frame: F,
    opts: RollingSharpeOptions<SchemaOfFrame<F>, K, As>,
  ): SameFrame<F, RollingSharpeSchema<SchemaOfFrame<F>, As>>;
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const As extends string = "rolling_sharpe",
  >(
    opts: RollingSharpeOptions<S, K, As>,
  ): FrameFn<S, RollingSharpeSchema<S, As>>;
} = /* @__PURE__ */ dualFrame(
  "qf.rollingSharpe",
  "returns riskFree annualize ddof on by orderBy window rows minPeriods as",
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const As extends string = "rolling_sharpe",
  >(
    opts: RollingSharpeOptions<S, K, As>,
  ): FrameFn<S, RollingSharpeSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.rollingSharpe() takes an options record.");
    rejectWindowAndRows(opts, "qf.rollingSharpe");
    assertNoOnAndOrderBy("qf.rollingSharpe", opts.on, opts.orderBy);
    const retCol = ident(opts.returns);
    const rf = opts.riskFree ?? 0;
    if (typeof rf !== "number" || !Number.isFinite(rf)) {
      fail("E-TYPE", `qf.rollingSharpe({ riskFree }) must be a finite number, got ${String(rf)}.`);
    }
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.rollingSharpe({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const ddof = opts.ddof ?? 1;
    if (ddof !== 0 && ddof !== 1) {
      fail("E-TYPE", `qf.rollingSharpe({ ddof }) must be 0 or 1, got ${String(ddof)}.`);
    }
    const minPeriods = opts.minPeriods ?? ddof + 1;
    if (!Number.isSafeInteger(minPeriods) || minPeriods < ddof + 1) {
      fail("E-TYPE", `qf.rollingSharpe({ minPeriods }) must be an integer >= ${ddof + 1}, got ${String(minPeriods)}.`);
    }
    const outCol = ident(opts.as ?? "rolling_sharpe");
    const byList = opts.by === undefined ? undefined : byListOf(opts.by as string | readonly string[]);
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;
    const scale = Math.sqrt(annualize);

    const sRet = "__qf_rs_ret";
    const sMean = "__qf_rs_mean";
    const sStd = "__qf_rs_std";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.rollingSharpe");
      requireCol(frame, retCol, { numeric: true, caller: "qf.rollingSharpe", label: "returns" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.rollingSharpe", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "qf.rollingSharpe", label: "on" });
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const rollOpts =
        opts.window !== undefined
          ? {
              window: opts.window,
              ...(onCol !== undefined ? { on: onCol } : {}),
              ...(byList ? { by: byList } : {}),
              minPeriods,
            }
          : {
              rows: opts.rows ?? 20,
              ...(byList ? { by: byList } : {}),
              ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
              minPeriods,
            };

      const out = frame
        .untyped()
        .assign((r) => ({ [sRet]: r[retCol]!.cast(t.Float64).nanToNull() }))
        .assign((r) => ({
          [sMean]: r[sRet]!.cast(t.Float64).mean().roll(rollOpts as never),
          [sStd]: r[sRet]!.cast(t.Float64).std({ ddof }).roll(rollOpts as never),
        }))
        .assign((r) => {
          const m = r[sMean]!.cast(t.Float64);
          const s = r[sStd]!.cast(t.Float64);
          const excess = rf === 0 ? m : m.sub(rf);
          const raw = excess.div(s).mul(scale);
          const ok = m.notNull().and(s.notNull()).and(s.gt(0)).and(s.isFinite()).and(raw.isFinite());
          return { [outCol]: when(ok, raw, null) };
        })
        .drop(sRet, sMean, sStd);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([outCol, nonAdditiveRole("Rolling Sharpe ratio cannot be summed or averaged across groups or periods.")] as const),
        ]),
      }).typed<RollingSharpeSchema<S, As>>();
    }) as FrameFn<S, RollingSharpeSchema<S, As>>;
  },
);

/**
 * Causal trailing annualized Sortino ratio over periodic `returns`:
 * `((mean(r) - riskFree) / sqrt(mean(min(0, r - mar)^2))) * sqrt(annualize)` over `rows` (default `20`) or time `window`.
 * `mar` defaults to `riskFree`. Emits `NULL` (never `±Inf`/`NaN`) when downside deviation is zero or non-finite.
 * Certified causal by `checkCausal()`.
 */
export const rollingSortino: {
  <
    F extends FrameLike,
    const K extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const As extends string = "rolling_sortino",
  >(
    frame: F,
    opts: RollingSortinoOptions<SchemaOfFrame<F>, K, As>,
  ): SameFrame<F, RollingSortinoSchema<SchemaOfFrame<F>, As>>;
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const As extends string = "rolling_sortino",
  >(
    opts: RollingSortinoOptions<S, K, As>,
  ): FrameFn<S, RollingSortinoSchema<S, As>>;
} = /* @__PURE__ */ dualFrame(
  "qf.rollingSortino",
  "returns riskFree mar annualize on by orderBy window rows minPeriods as",
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const As extends string = "rolling_sortino",
  >(
    opts: RollingSortinoOptions<S, K, As>,
  ): FrameFn<S, RollingSortinoSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.rollingSortino() takes an options record.");
    rejectWindowAndRows(opts, "qf.rollingSortino");
    assertNoOnAndOrderBy("qf.rollingSortino", opts.on, opts.orderBy);
    const retCol = ident(opts.returns);
    const rf = opts.riskFree ?? 0;
    if (typeof rf !== "number" || !Number.isFinite(rf)) {
      fail("E-TYPE", `qf.rollingSortino({ riskFree }) must be a finite number, got ${String(rf)}.`);
    }
    const mar = opts.mar ?? rf;
    if (typeof mar !== "number" || !Number.isFinite(mar)) {
      fail("E-TYPE", `qf.rollingSortino({ mar }) must be a finite number, got ${String(mar)}.`);
    }
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.rollingSortino({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const minPeriods = opts.minPeriods ?? 2;
    if (!Number.isSafeInteger(minPeriods) || minPeriods < 1) {
      fail("E-TYPE", `qf.rollingSortino({ minPeriods }) must be an integer >= 1, got ${String(minPeriods)}.`);
    }
    const outCol = ident(opts.as ?? "rolling_sortino");
    const byList = opts.by === undefined ? undefined : byListOf(opts.by as string | readonly string[]);
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;
    const scale = Math.sqrt(annualize);

    const sRet = "__qf_rso_ret";
    const sDownSq = "__qf_rso_dsq";
    const sMean = "__qf_rso_mean";
    const sMeanDownSq = "__qf_rso_mdsq";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.rollingSortino");
      requireCol(frame, retCol, { numeric: true, caller: "qf.rollingSortino", label: "returns" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.rollingSortino", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "qf.rollingSortino", label: "on" });
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const rollOpts =
        opts.window !== undefined
          ? {
              window: opts.window,
              ...(onCol !== undefined ? { on: onCol } : {}),
              ...(byList ? { by: byList } : {}),
              minPeriods,
            }
          : {
              rows: opts.rows ?? 20,
              ...(byList ? { by: byList } : {}),
              ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
              minPeriods,
            };

      const out = frame
        .untyped()
        .assign((r) => {
          const ret = r[retCol]!.cast(t.Float64).nanToNull();
          const diff = mar === 0 ? ret : ret.sub(mar);
          const down = when(
            [
              [diff.lt(0), diff.mul(diff)],
              [diff.notNull(), lit(0, t.Float64)],
            ],
            null,
          );
          return {
            [sRet]: ret,
            [sDownSq]: down,
          };
        })
        .assign((r) => ({
          [sMean]: r[sRet]!.cast(t.Float64).mean().roll(rollOpts as never),
          [sMeanDownSq]: r[sDownSq]!.cast(t.Float64).mean().roll(rollOpts as never),
        }))
        .assign((r) => {
          const m = r[sMean]!.cast(t.Float64);
          const mdsq = r[sMeanDownSq]!.cast(t.Float64);
          const dd = when(mdsq.notNull().and(mdsq.gt(0)), mdsq.sqrt(), null);
          const excess = rf === 0 ? m : m.sub(rf);
          const raw = excess.div(dd).mul(scale);
          const ok = m.notNull().and(dd.notNull()).and(dd.gt(0)).and(dd.isFinite()).and(raw.isFinite());
          return { [outCol]: when(ok, raw, null) };
        })
        .drop(sRet, sDownSq, sMean, sMeanDownSq);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([outCol, nonAdditiveRole("Rolling Sortino ratio cannot be summed or averaged across groups or periods.")] as const),
        ]),
      }).typed<RollingSortinoSchema<S, As>>();
    }) as FrameFn<S, RollingSortinoSchema<S, As>>;
  },
);

/**
 * Portfolio exposure & concentration summary per group (`by`):
 * computes `net_exposure`, `gross_exposure`, `long_exposure`, `short_exposure`, `long_count`, `short_count`,
 * `position_count`, gross-normalized Herfindahl-Hirschman Index `hhi = sum(w^2) / gross^2`,
 * `effective_n = 1 / hhi`, and `max_abs_weight`.
 */
export const portfolioExposure: {
  <
    F extends FrameLike,
    const W extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const By extends keyof SchemaOfFrame<F> & string = never,
    const Prefix extends string = "",
  >(
    frame: F,
    opts: PortfolioExposureOptions<SchemaOfFrame<F>, W, By, Prefix>,
  ): SameFrame<F, PortfolioExposureSchema<SchemaOfFrame<F>, By, Prefix>>;
  <
    S extends Schema = DynamicSchema,
    const W extends NumericKey<S> = NumericKey<S>,
    const By extends keyof S & string = never,
    const Prefix extends string = "",
  >(
    opts: PortfolioExposureOptions<S, W, By, Prefix>,
  ): FrameFn<S, PortfolioExposureSchema<S, By, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "qf.portfolioExposure",
  "weight by prefix",
  <
    S extends Schema = DynamicSchema,
    const W extends NumericKey<S> = NumericKey<S>,
    const By extends keyof S & string = never,
    const Prefix extends string = "",
  >(
    opts: PortfolioExposureOptions<S, W, By, Prefix>,
  ): FrameFn<S, PortfolioExposureSchema<S, By, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.portfolioExposure() takes an options record.");
    const weightCol = ident(opts.weight);
    const byList = byListOf(opts.by as string | readonly string[] | undefined);
    const prefix = requirePrefix(opts.prefix, "qf.portfolioExposure");

    const netCol = ident(`${prefix}net_exposure`);
    const grossCol = ident(`${prefix}gross_exposure`);
    const longCol = ident(`${prefix}long_exposure`);
    const shortCol = ident(`${prefix}short_exposure`);
    const longCntCol = ident(`${prefix}long_count`);
    const shortCntCol = ident(`${prefix}short_count`);
    const posCntCol = ident(`${prefix}position_count`);
    const hhiCol = ident(`${prefix}hhi`);
    const effNCol = ident(`${prefix}effective_n`);
    const maxAbsCol = ident(`${prefix}max_abs_weight`);
    const sSumSq = "__qf_pe_sum_sq";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.portfolioExposure");
      requireCol(frame, weightCol, { numeric: true, caller: "qf.portfolioExposure", label: "weight" });
      for (const c of byList) requireCol(frame, c, { caller: "qf.portfolioExposure", label: "by" });

      const out = frame
        .untyped()
        .groupBy(byList)
        .agg((r) => {
          const w = r[weightCol]!.cast(t.Float64).nanToNull();
          const absW = w.abs();
          const isLong = w.notNull().and(w.gt(0));
          const isShort = w.notNull().and(w.lt(0));
          const isActive = w.notNull().and(w.ne(0));
          return {
            [netCol]: w.sum(),
            [grossCol]: absW.sum(),
            [longCol]: when([[isLong, w]], lit(0, t.Float64)).sum(),
            [shortCol]: when([[isShort, absW]], lit(0, t.Float64)).sum(),
            [longCntCol]: count().where(isLong),
            [shortCntCol]: count().where(isShort),
            [posCntCol]: count().where(isActive),
            [sSumSq]: w.mul(w).sum(),
            [maxAbsCol]: absW.max(),
          };
        })
        .assign((r) => {
          const gross = r[grossCol]!.cast(t.Float64);
          const sumSq = r[sSumSq]!.cast(t.Float64);
          const gSq = gross.mul(gross);
          const hasGross = gross.notNull().and(gross.gt(0)).and(sumSq.notNull()).and(sumSq.gt(0));
          return {
            [hhiCol]: when([[hasGross, sumSq.div(gSq)]], null),
            [effNCol]: when([[hasGross, gSq.div(sumSq)]], null),
          };
        })
        .drop(sSumSq);

      const roled = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([netCol, nonAdditiveRole("Portfolio net exposure is a cross-sectional snapshot and cannot be summed across dates.")] as const),
          Object.freeze([grossCol, nonAdditiveRole("Portfolio gross exposure is a cross-sectional snapshot and cannot be summed across dates.")] as const),
          Object.freeze([longCol, nonAdditiveRole("Portfolio long exposure is a cross-sectional snapshot and cannot be summed across dates.")] as const),
          Object.freeze([shortCol, nonAdditiveRole("Portfolio short exposure is a cross-sectional snapshot and cannot be summed across dates.")] as const),
          Object.freeze([longCntCol, nonAdditiveRole("Portfolio long position count is a cross-sectional snapshot and cannot be summed across dates.")] as const),
          Object.freeze([shortCntCol, nonAdditiveRole("Portfolio short position count is a cross-sectional snapshot and cannot be summed across dates.")] as const),
          Object.freeze([posCntCol, nonAdditiveRole("Portfolio active position count is a cross-sectional snapshot and cannot be summed across dates.")] as const),
          Object.freeze([hhiCol, nonAdditiveRole("Herfindahl-Hirschman Index (HHI) cannot be summed or averaged.")] as const),
          Object.freeze([effNCol, nonAdditiveRole("Effective position count (1/HHI) cannot be summed or averaged.")] as const),
          Object.freeze([maxAbsCol, nonAdditiveRole("Maximum absolute position weight cannot be summed or averaged.")] as const),
        ]),
      });

      return (byList.length > 0 ? sortBySpecs(roled, byList.map((c) => asc(c))) : roled).typed<
        PortfolioExposureSchema<S, By, Prefix>
      >();
    }) as FrameFn<S, PortfolioExposureSchema<S, By, Prefix>>;
  },
);

/**
 * Brinson performance attribution vs benchmark by `sector` (and optional `by` outer keys):
 * - `"bf"` (Brinson-Fachler, default): `allocation = (w_p - w_b) * (r_b - R_b)`, `selection = w_b * (r_p - r_b)`,
 *   `interaction = (w_p - w_b) * (r_p - r_b)`, where `R_b = sum(w_b * r_b)` over `by` via `.sum().over(...)`.
 * - `"bhb"` (Brinson-Hood-Beebower): `allocation = (w_p - w_b) * r_b`, `selection = w_b * (r_p - r_b)`,
 *   `interaction = (w_p - w_b) * (r_p - r_b)`.
 */
export const brinsonAttribution: {
  <
    F extends FrameLike,
    const Sector extends keyof SchemaOfFrame<F> & string = keyof SchemaOfFrame<F> & string,
    const Prefix extends string = "",
  >(
    frame: F,
    opts: BrinsonAttributionOptions<SchemaOfFrame<F>, Sector, never, Prefix> & { readonly by: readonly [] },
  ): SameFrame<F, BrinsonAttributionSchema<SchemaOfFrame<F>, Sector, never, Prefix>>;
  <
    F extends FrameLike,
    const Sector extends keyof SchemaOfFrame<F> & string = keyof SchemaOfFrame<F> & string,
    const By extends keyof SchemaOfFrame<F> & string = never,
    const Prefix extends string = "",
  >(
    frame: F,
    opts: BrinsonAttributionOptions<SchemaOfFrame<F>, Sector, By, Prefix>,
  ): SameFrame<
    F,
    BrinsonAttributionSchema<
      SchemaOfFrame<F>,
      Sector,
      [By] extends [never] ? Exclude<keyof SchemaOfFrame<F> & EntityKeysOfFrame<F>, Sector> : By,
      Prefix
    >
  >;
  <
    S extends Schema = DynamicSchema,
    const Sector extends keyof S & string = keyof S & string,
    const By extends keyof S & string = never,
    const Prefix extends string = "",
  >(
    opts: BrinsonAttributionOptions<S, Sector, By, Prefix>,
  ): FrameFn<S, BrinsonAttributionSchema<S, Sector, By, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "qf.brinsonAttribution",
  "sector portfolioWeight benchmarkWeight portfolioReturn benchmarkReturn by model prefix",
  <
    S extends Schema = DynamicSchema,
    const Sector extends keyof S & string = keyof S & string,
    const By extends keyof S & string = never,
    const Prefix extends string = "",
  >(
    opts: BrinsonAttributionOptions<S, Sector, By, Prefix>,
  ): FrameFn<S, BrinsonAttributionSchema<S, Sector, By, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.brinsonAttribution() takes an options record.");
    const sectorCol = ident(opts.sector);
    const wpCol = ident(opts.portfolioWeight);
    const wbCol = ident(opts.benchmarkWeight);
    const rpCol = ident(opts.portfolioReturn);
    const rbCol = ident(opts.benchmarkReturn);
    if (opts.by !== undefined) byListOf(opts.by as string | readonly string[]);
    const model = opts.model ?? "bf";
    if (model !== "bf" && model !== "bhb") {
      fail("E-TYPE", `qf.brinsonAttribution({ model }) must be "bf" or "bhb", got ${JSON.stringify(model)}.`);
    }
    const prefix = requirePrefix(opts.prefix, "qf.brinsonAttribution");

    const outWp = ident(`${prefix}portfolio_weight`);
    const outWb = ident(`${prefix}benchmark_weight`);
    const outAw = ident(`${prefix}active_weight`);
    const outRp = ident(`${prefix}portfolio_return`);
    const outRb = ident(`${prefix}benchmark_return`);
    const outAr = ident(`${prefix}active_return`);
    const outAlloc = ident(`${prefix}allocation`);
    const outSel = ident(`${prefix}selection`);
    const outInter = ident(`${prefix}interaction`);
    const outTot = ident(`${prefix}total_effect`);

    const sWpRp = "__qf_br_wprp";
    const sWbRb = "__qf_br_wbrb";
    const sRpMean = "__qf_br_rpm";
    const sRbMean = "__qf_br_rbm";
    const sTotalRb = "__qf_br_tot_rb";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.brinsonAttribution");
      requireCol(frame, sectorCol, { caller: "qf.brinsonAttribution", label: "sector" });
      requireCol(frame, wpCol, { numeric: true, caller: "qf.brinsonAttribution", label: "portfolioWeight" });
      requireCol(frame, wbCol, { numeric: true, caller: "qf.brinsonAttribution", label: "benchmarkWeight" });
      requireCol(frame, rpCol, { numeric: true, caller: "qf.brinsonAttribution", label: "portfolioReturn" });
      requireCol(frame, rbCol, { numeric: true, caller: "qf.brinsonAttribution", label: "benchmarkReturn" });
      const byList = resolveByRole(frame, opts.by as string | readonly string[] | undefined, [sectorCol]);
      for (const c of byList) requireCol(frame, c, { caller: "qf.brinsonAttribution", label: "by" });

      const groupKeys = [...byList, sectorCol];
      const sectorAgg = frame
        .untyped()
        .groupBy(groupKeys)
        .agg((r) => {
          const wp = r[wpCol]!.cast(t.Float64).nanToNull().fillNull(0);
          const wb = r[wbCol]!.cast(t.Float64).nanToNull().fillNull(0);
          const rp = r[rpCol]!.cast(t.Float64).nanToNull();
          const rb = r[rbCol]!.cast(t.Float64).nanToNull();
          return {
            [outWp]: wp.sum(),
            [outWb]: wb.sum(),
            [sWpRp]: wp.mul(rp.fillNull(0)).sum(),
            [sWbRb]: wb.mul(rb.fillNull(0)).sum(),
            [sRpMean]: rp.mean(),
            [sRbMean]: rb.mean(),
          };
        })
        .assign((r) => {
          const wp = r[outWp]!.cast(t.Float64);
          const wb = r[outWb]!.cast(t.Float64);
          const rp = when([[wp.abs().gt(1e-15), r[sWpRp]!.cast(t.Float64).div(wp)]], r[sRpMean]!.cast(t.Float64).fillNull(0));
          const rb = when([[wb.abs().gt(1e-15), r[sWbRb]!.cast(t.Float64).div(wb)]], r[sRbMean]!.cast(t.Float64).fillNull(0));
          return {
            [outAw]: wp.sub(wb),
            [outRp]: rp,
            [outRb]: rb,
            [outAr]: rp.sub(rb),
            ...(model === "bf"
              ? {
                  [sTotalRb]:
                    byList.length > 0
                      ? r[sWbRb]!.cast(t.Float64).sum().over({ by: byList })
                      : r[sWbRb]!.cast(t.Float64).sum().over(),
                }
              : {}),
          };
        })
        .assign((r) => {
          const aw = r[outAw]!.cast(t.Float64);
          const wb = r[outWb]!.cast(t.Float64);
          const rb = r[outRb]!.cast(t.Float64);
          const ar = r[outAr]!.cast(t.Float64);
          const alloc = model === "bf" ? aw.mul(rb.sub(r[sTotalRb]!.cast(t.Float64))) : aw.mul(rb);
          const sel = wb.mul(ar);
          const inter = aw.mul(ar);
          return {
            [outAlloc]: alloc,
            [outSel]: sel,
            [outInter]: inter,
            [outTot]: alloc.add(sel).add(inter),
          };
        });

      const dropCols = [sWpRp, sWbRb, sRpMean, sRbMean, ...(model === "bf" ? [sTotalRb] : [])];
      const cleaned = sectorAgg.drop(...dropCols);
      const roled = withOptionalRoles(cleaned, {
        measures: Object.freeze([
          Object.freeze([outWp, nonAdditiveRole("Portfolio sector weight cannot be summed across periods.")] as const),
          Object.freeze([outWb, nonAdditiveRole("Benchmark sector weight cannot be summed across periods.")] as const),
          Object.freeze([outAw, nonAdditiveRole("Active sector weight cannot be summed across periods.")] as const),
          Object.freeze([outRp, nonAdditiveRole("Sector portfolio return cannot be summed or averaged without weighting.")] as const),
          Object.freeze([outRb, nonAdditiveRole("Sector benchmark return cannot be summed or averaged without weighting.")] as const),
          Object.freeze([outAr, nonAdditiveRole("Sector active return cannot be summed or averaged without weighting.")] as const),
          Object.freeze([outAlloc, additiveRole()] as const),
          Object.freeze([outSel, additiveRole()] as const),
          Object.freeze([outInter, additiveRole()] as const),
          Object.freeze([outTot, additiveRole()] as const),
        ]),
      });

      return sortBySpecs(roled, groupKeys.map((c) => asc(c))).typed<BrinsonAttributionSchema<S, Sector, By, Prefix>>();
    }) as FrameFn<S, BrinsonAttributionSchema<S, Sector, By, Prefix>>;
  },
);

/**
 * Calendar month-end or quarter-end period returns using `#510` (`lastDayOfMonth`, `startOfQuarter`, `addMonths`):
 * - `returns` mode: compounds simple periodic returns within each period (`exp(sum(ln(1 + r))) - 1`, handling `-100%` wipeout and guarding `1 + r < 0`).
 * - `price` mode: picks the last observation per `(by..., period_end)` via deterministic `argMax([time, ...tieBreak])` and computes `end_price / prev_end_price - 1`.
 */
export const periodReturns: {
  <
    F extends FrameLike,
    const PeriodCol extends string = "period_end",
    const As extends string = "period_return",
  >(
    frame: F,
    opts: PeriodReturnsOptions<SchemaOfFrame<F>, never, PeriodCol, As> & { readonly by: readonly [] },
  ): SameFrame<F, PeriodReturnsSchema<SchemaOfFrame<F>, never, PeriodCol, As>>;
  <
    F extends FrameLike,
    const By extends keyof SchemaOfFrame<F> & string = never,
    const PeriodCol extends string = "period_end",
    const As extends string = "period_return",
  >(
    frame: F,
    opts: PeriodReturnsOptions<SchemaOfFrame<F>, By, PeriodCol, As>,
  ): SameFrame<
    F,
    PeriodReturnsSchema<
      SchemaOfFrame<F>,
      [By] extends [never] ? Exclude<keyof SchemaOfFrame<F> & EntityKeysOfFrame<F>, PeriodCol> : Exclude<By, PeriodCol>,
      PeriodCol,
      As
    >
  >;
  <
    S extends Schema = DynamicSchema,
    const By extends keyof S & string = never,
    const PeriodCol extends string = "period_end",
    const As extends string = "period_return",
  >(
    opts: PeriodReturnsOptions<S, By, PeriodCol, As>,
  ): FrameFn<S, PeriodReturnsSchema<S, By, PeriodCol, As>>;
} = /* @__PURE__ */ dualFrame(
  "qf.periodReturns",
  "on time price returns by period tz periodCol as tieBreak",
  <
    S extends Schema = DynamicSchema,
    const By extends keyof S & string = never,
    const PeriodCol extends string = "period_end",
    const As extends string = "period_return",
  >(
    opts: PeriodReturnsOptions<S, By, PeriodCol, As>,
  ): FrameFn<S, PeriodReturnsSchema<S, By, PeriodCol, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.periodReturns() takes an options record.");
    const explicitTime = resolveTimeAlias(opts.on as string | undefined, opts.time as string | undefined, "qf.periodReturns", "time");
    const hasPrice = opts.price !== undefined;
    const hasReturns = opts.returns !== undefined;
    if (hasPrice === hasReturns) {
      fail("E-TYPE", "qf.periodReturns() requires exactly one of `price` or `returns`.");
    }
    const priceCol = hasPrice ? ident(opts.price!) : undefined;
    const retCol = hasReturns ? ident(opts.returns!) : undefined;
    const period = opts.period ?? "month";
    if (period !== "month" && period !== "quarter") {
      fail("E-TYPE", `qf.periodReturns({ period }) must be "month" or "quarter", got ${JSON.stringify(period)}.`);
    }
    const tz = requireTz(opts.tz, "qf.periodReturns");
    const periodCol = ident(opts.periodCol ?? "period_end");
    const outCol = ident(opts.as ?? "period_return");
    if (opts.by !== undefined) byListOf(opts.by as string | readonly string[]);
    const tieBreakList = byListOf(opts.tieBreak);

    const sLogSum = "__qf_pr_log_sum";
    const sNegCnt = "__qf_pr_neg_cnt";
    const sZeroCnt = "__qf_pr_zero_cnt";
    const sEndPx = "__qf_pr_end_px";
    const sPrevPx = "__qf_pr_prev_px";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.periodReturns");
      const timeCol = resolveTimeCol(frame, explicitTime, "date");
      const timeRt = requireTemporalCol(frame, timeCol, "qf.periodReturns", "time");
      if (priceCol !== undefined) requireCol(frame, priceCol, { numeric: true, caller: "qf.periodReturns", label: "price" });
      if (retCol !== undefined) requireCol(frame, retCol, { numeric: true, caller: "qf.periodReturns", label: "returns" });
      const byList = resolveByRole(frame, opts.by as string | readonly string[] | undefined, [periodCol]);
      for (const c of byList) requireCol(frame, c, { caller: "qf.periodReturns", label: "by" });
      for (const c of tieBreakList) requireCol(frame, c, { caller: "qf.periodReturns", label: "tieBreak" });

      const groupKeys = [...byList, periodCol];
      const withPeriod = frame
        .untyped()
        .filter((r) => r[timeCol]!.notNull())
        .assign((r) => ({
          [periodCol]: periodEndDateExpr(r[timeCol]!, period, timeRt, tz),
        }));

      let out: Frame<DynamicSchema>;
      if (retCol !== undefined) {
        out = withPeriod
          .groupBy(groupKeys)
          .agg((r) => {
            const ret = r[retCol]!.cast(t.Float64).nanToNull();
            const gross = ret.add(1);
            const posGross = ret.notNull().and(gross.gt(0));
            const safeGross = when([[posGross, gross]], lit(1, t.Float64)) as unknown as QfFloatExpr;
            return {
              obs: count().where(ret.notNull()),
              [sLogSum]: when([[posGross, safeGross.ln()]], lit(0, t.Float64)).sum(),
              [sNegCnt]: count().where(ret.notNull().and(gross.lt(0))),
              [sZeroCnt]: count().where(ret.notNull().and(gross.eq(0))),
            };
          })
          .assign((r) => {
            const obs = r["obs"]!.cast(t.Int64);
            const neg = r[sNegCnt]!.cast(t.Int64);
            const zero = r[sZeroCnt]!.cast(t.Int64);
            const logSum = r[sLogSum]!.cast(t.Float64);
            return {
              [outCol]: when(
                [
                  [obs.eq(0).or(neg.gt(0)), lit(null, t.Float64)],
                  [zero.gt(0), lit(-1, t.Float64)],
                ],
                logSum.exp().sub(1),
              ),
            };
          })
          .drop(sLogSum, sNegCnt, sZeroCnt);
      } else {
        const cleanPx = withPeriod.assign((r) => ({ [sEndPx]: r[priceCol!]!.cast(t.Float64).nanToNull() }));
        const argOrderCols =
          tieBreakList.length > 0
            ? [timeCol, ...tieBreakList.filter((c) => c !== timeCol)]
            : resolveOrderSpec(frame, timeCol);
        const perPeriod = cleanPx.groupBy(groupKeys).agg((r) => {
          const px = r[sEndPx]!.cast(t.Float64);
          const argKey =
            argOrderCols.length > 1
              ? argOrderCols.map((c) => r[c]!)
              : r[argOrderCols[0]!]!;
          return {
            obs: count().where(px.notNull()),
            [sEndPx]: px.argMax(argKey as never).where(px.notNull()),
          };
        });
        const shiftScope = {
          ...(byList.length > 0 ? { by: byList } : {}),
          orderBy: [asc(periodCol)],
        };
        out = perPeriod
          .assign((r) => ({
            [sPrevPx]: r[sEndPx]!.cast(t.Float64).shift(1, shiftScope as never),
          }))
          .assign((r) => {
            const cur = r[sEndPx]!.cast(t.Float64);
            const prev = r[sPrevPx]!.cast(t.Float64);
            return {
              [outCol]: when([[cur.notNull().and(prev.notNull()).and(prev.gt(0)), cur.div(prev).sub(1)]], null),
            };
          })
          .drop(sEndPx, sPrevPx);
      }

      const roled = withOptionalRoles(out, {
        eventTime: periodCol,
        ...(byList.length > 0 ? { entityKeys: Object.freeze([...byList]) } : {}),
        uniqueOrder: true as const,
        measures: Object.freeze([
          Object.freeze(["obs", additiveRole()] as const),
          Object.freeze([outCol, nonAdditiveRole("Compounded period return cannot be summed or averaged without compounding.")] as const),
        ]),
      });

      return sortBySpecs(roled, groupKeys.map((c) => asc(c))).typed<PeriodReturnsSchema<S, By, PeriodCol, As>>();
    }) as FrameFn<S, PeriodReturnsSchema<S, By, PeriodCol, As>>;
  },
);

