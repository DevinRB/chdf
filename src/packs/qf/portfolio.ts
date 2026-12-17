import type {
  Agg,
  DynamicSchema,
  Frame,
  FrameFn,
  NumericKey,
  Schema,
  TFloat,
} from "../../../spec/contracts.ts";
import type {
  QfFloatExpr,
  VolTargetWeightsSchema,
  RollingBetaSchema,
  VolTargetWeightsOptions,
  RollingBetaOptions,
  SortinoOptions,
  CalmarOptions,
  InformationRatioOptions,
} from "./types.ts";
import { ident } from "../../classify.ts";
import { fail } from "../../errors.ts";
import { takes } from "../../takes.ts";
import { requireCol, requireFrame, requirePrefix } from "../_cols.ts";
import { asFloatExpr, safeRoles, withOptionalRoles } from "../_shared.ts";
import { aggGuard, asc, count, lit, orderTimeCol, t, when } from "./helpers.ts";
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
export const volTargetWeights: <
  S extends Schema = DynamicSchema,
  const K extends NumericKey<S> = NumericKey<S>,
  const Prefix extends string = "",
  const TargetVol extends number | undefined = undefined,
>(
  opts: VolTargetWeightsOptions<S, K, Prefix, TargetVol>,
) => FrameFn<S, VolTargetWeightsSchema<S, Prefix, TargetVol>> = /* @__PURE__ */ takes(
  "qf.volTargetWeights",
  "1 price returns by on orderBy window rows minPeriods annualize ddof method zeroMean budget targetVol maxLeverage lagWeights prefix",
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
    const TargetVol extends number | undefined = undefined,
  >(
    opts: VolTargetWeightsOptions<S, K, Prefix, TargetVol>,
  ): FrameFn<S, VolTargetWeightsSchema<S, Prefix, TargetVol>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.volTargetWeights() takes an options record.");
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
    const byList = Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    if (byList.length === 0) fail("E-TYPE", "qf.volTargetWeights({ by }) requires at least one asset partition column.");
    const timeCol = orderTimeCol(opts.orderBy, opts.on as string | undefined, "qf.volTargetWeights()");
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
    const orderSpec = opts.orderBy ?? (opts.on !== undefined ? [asc(ident(opts.on as string))] : [asc(timeCol)]);

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.volTargetWeights");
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
        u = withOptionalRoles(u, { eventTime: timeCol }).untyped();
      }

      let withVol: Frame<DynamicSchema>;
      if (priceCol !== undefined) {
        withVol = u
          .pipe(
            realizedVol({
              price: priceCol as never,
              by: byList as never,
              ...(opts.on !== undefined ? { on: opts.on as never } : {}),
              ...(opts.orderBy !== undefined ? { orderBy: opts.orderBy } : {}),
              ...(opts.window !== undefined ? { window: opts.window } : { rows: opts.rows ?? 20 }),
              ...(opts.minPeriods !== undefined ? { minPeriods: opts.minPeriods } : {}),
              ...(opts.annualize !== undefined ? { annualize: opts.annualize } : {}),
              ...(opts.ddof !== undefined ? { ddof: opts.ddof } : {}),
              ...(opts.method !== undefined ? { method: opts.method } : {}),
              ...(opts.zeroMean !== undefined ? { zeroMean: opts.zeroMean } : {}),
              as: volCol as never,
            }),
          )
          .untyped();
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
        const withRet = u
          .assign((r) => ({
            [sRetClean]: r[returnsCol!]!.cast(t.Float64).nanToNull(),
          }))
          .untyped();
        withVol = zeroMean
          ? withRet
              .assign((r) => {
                const ret = r[sRetClean]!.cast(t.Float64);
                return { [sRetSq]: ret.mul(ret) };
              })
              .untyped()
              .assign((r) => ({
                [sMeanSq]: r[sRetSq]!.cast(t.Float64).mean().roll(rollOpts as never),
              }))
              .untyped()
              .assign((r) => {
                const m = r[sMeanSq]!.cast(t.Float64);
                return {
                  [volCol]: when([[m.notNull().and(m.ge(0)), m.sqrt().mul(scale)]], null),
                };
              })
              .untyped()
              .drop(sRetClean as never, sRetSq as never, sMeanSq as never)
              .untyped()
          : withRet
              .assign((r) => ({
                [volCol]: r[sRetClean]!.cast(t.Float64).std({ ddof: opts.ddof ?? 1 }).roll(rollOpts as never).mul(scale),
              }))
              .untyped()
              .drop(sRetClean as never)
              .untyped();
      }

      const withRaw = withVol
        .assign((r) => {
          const v = r[volCol]!.cast(t.Float64);
          const b = budgetCol !== undefined ? r[budgetCol]!.cast(t.Float64).nanToNull() : (lit(1, t.Float64) as unknown as QfFloatExpr);
          const valid = v.notNull().and(v.gt(0)).and(b.notNull()).and(b.gt(0));
          const raw = when([[valid, b.div(v)]], null);
          return targetVol !== undefined
            ? { [rawCol]: raw, [sBudgetSq]: when([[valid, b.mul(b)]], null) }
            : { [rawCol]: raw };
        })
        .untyped();

      // Single-scan same-timestamp cross-sectional normalization: partitioned on `eventTime` (`timeCol`) so `checkCausal()` certifies zero lookahead and zero `A-CTE-RESCAN`.
      const withSums = withRaw
        .assign((r) => ({
          [sSumRaw]: r[rawCol]!.cast(t.Float64).sum().over({ by: [timeCol] }),
          ...(targetVol !== undefined ? { [sSumBudgetSq]: r[sBudgetSq]!.cast(t.Float64).sum().over({ by: [timeCol] }) } : {}),
        }))
        .untyped();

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
          .untyped()
          .drop(sSumRaw as never)
          .untyped();
        if (lagWeights > 0) {
          out = out
            .assign((r) => ({
              [weightCol]: r[weightCol]!.cast(t.Float64).shift(lagWeights, shiftScope as never),
            }))
            .untyped();
        }
        return out.typed<VolTargetWeightsSchema<S, Prefix, TargetVol>>();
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
        .untyped()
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
        .untyped()
        .assign((r) => {
          const w = r[weightCol]!.cast(t.Float64);
          const lev = r[levCol]!.cast(t.Float64);
          return {
            [scaledCol]: when([[w.notNull().and(lev.notNull()), w.mul(lev)]], null),
          };
        })
        .untyped()
        .drop(sSumRaw as never, sBudgetSq as never, sSumBudgetSq as never)
        .untyped();

      if (lagWeights > 0) {
        out = out
          .assign((r) => ({
            [weightCol]: r[weightCol]!.cast(t.Float64).shift(lagWeights, shiftScope as never),
            [levCol]: r[levCol]!.cast(t.Float64).shift(lagWeights, shiftScope as never),
            [scaledCol]: r[scaledCol]!.cast(t.Float64).shift(lagWeights, shiftScope as never),
          }))
          .untyped();
      }
      if (typeof (out as unknown as { withRoles?: unknown }).withRoles === "function") {
        out = out
          .withRoles({
            assumptions: Object.freeze([
              "qf.volTargetWeights: diagonal (zero-correlation) portfolio volatility proxy used for targetVol scaling",
            ]),
          })
          .untyped();
      }
      return out.typed<VolTargetWeightsSchema<S, Prefix, TargetVol>>();
    }) as FrameFn<S, VolTargetWeightsSchema<S, Prefix, TargetVol>>;
  },
);

/**
 * Causal trailing window OLS regression of `assetReturn` against `factorReturn` over `rows` (or time `window`):
 * emits `<prefix>beta = Cov(r_a, r_f) / Var(r_f)`, `<prefix>alpha = mean(r_a) - beta * mean(r_f)`, and
 * `<prefix>residual = assetReturn - beta * factorReturn`. Pure core IR (zero opaque calls); certified causal by `checkCausal()`.
 */
export const rollingBeta: <
  S extends Schema = DynamicSchema,
  const A extends NumericKey<S> = NumericKey<S>,
  const F extends NumericKey<S> = NumericKey<S>,
  const Prefix extends string = "",
>(
  opts: RollingBetaOptions<S, A, F, Prefix>,
) => FrameFn<S, RollingBetaSchema<S, Prefix>> = /* @__PURE__ */ takes(
  "qf.rollingBeta",
  "1 assetReturn factorReturn on by orderBy window rows minPeriods prefix",
  <
    S extends Schema = DynamicSchema,
    const A extends NumericKey<S> = NumericKey<S>,
    const F extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
  >(
    opts: RollingBetaOptions<S, A, F, Prefix>,
  ): FrameFn<S, RollingBetaSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.rollingBeta() takes an options record.");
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
    const orderSpec = opts.orderBy ?? (opts.on ? [asc(ident(opts.on as string))] : undefined);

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
      if (opts.on !== undefined) requireCol(frame, opts.on as string, { caller: "qf.rollingBeta", label: "on" });
      const u = frame.untyped();
      const rollOpts =
        opts.window !== undefined
          ? {
              window: opts.window,
              ...(opts.on ? { on: ident(opts.on as string) } : {}),
              ...(byList ? { by: byList } : {}),
              minPeriods,
            }
          : {
              rows: opts.rows ?? 20,
              ...(byList ? { by: byList } : {}),
              ...(orderSpec ? { orderBy: orderSpec } : {}),
              minPeriods,
            };

      return u
        .assign((r) => {
          const y = r[assetCol]!.cast(t.Float64).nanToNull();
          const x = r[factorCol]!.cast(t.Float64).nanToNull();
          const valid = x.notNull().and(y.notNull());
          return {
            [sX]: when([[valid, x]], null),
            [sY]: when([[valid, y]], null),
          };
        })
        .untyped()
        .assign((r) => ({
          [sMeanX]: r[sX]!.cast(t.Float64).mean().roll(rollOpts as never),
          [sMeanY]: r[sY]!.cast(t.Float64).mean().roll(rollOpts as never),
          [sCov]: r[sY]!.cast(t.Float64).cov(r[sX]!.cast(t.Float64), { ddof: 0 }).roll(rollOpts as never),
          [sVarX]: r[sX]!.cast(t.Float64).var({ ddof: 0 }).roll(rollOpts as never),
        }))
        .untyped()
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
            .and(vx.mul(0).eq(0))
            .and(cov.mul(0).eq(0))
            .and(mx.mul(0).eq(0))
            .and(my.mul(0).eq(0))
            .and(vx.gt(0))
            .and(vx.sqrt().gt(mx.abs().mul(1e-14)))
            .and(rawBeta.mul(0).eq(0));
          return {
            [betaCol]: when([[ok, rawBeta]], null),
          };
        })
        .untyped()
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
        .untyped()
        .drop(
          sX as never,
          sY as never,
          sMeanX as never,
          sMeanY as never,
          sCov as never,
          sVarX as never,
        )
        .typed<RollingBetaSchema<S, Prefix>>();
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
    return aggGuard(downsideDev.gt(0).and(downsideDev.mul(0).eq(0)), excessMean.div(downsideDev).mul(scale));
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
      return aggGuard(maxDdMag.gt(0).and(maxDdMag.mul(0).eq(0)), annReturn.div(maxDdMag));
    }
    const onePlus = ret.add(1) as unknown as QfFloatExpr;
    const validRow = ret.notNull().and(onePlus.gt(0));
    const safeGross = when([[validRow, onePlus]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const logGross = when([[validRow, safeGross.ln()]], null) as unknown as QfFloatExpr;
    const bad = count().where(ret.notNull().and(onePlus.le(0)));
    const annReturn = logGross.mean().mul(annualize).exp().sub(1);
    return aggGuard(maxDdMag.gt(0).and(maxDdMag.mul(0).eq(0)).and(bad.eq(0)), annReturn.div(maxDdMag));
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
