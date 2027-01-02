import type * as C from "../../../spec/contracts.ts";
import type {
  Agg,
  AnyFrame,
  DynamicSchema,
  Expr,
  Frame,
  FrameFn,
  LocalFrame,
  Measure,
  NumericKey,
  OrderSpec,
  Schema,
  TBool,
  TFloat,
  TemporalKey,
} from "../../../spec/contracts.ts";
import type {
  EntityKeysOfFrame,
  FrameLike,
  MatchingFrame,
  SameFrame,
  SchemaOfFrame,
} from "../_types.ts";
import type {
  QfNumInput,
  QfFloatExpr,
  CvarSchema,
  MaxDrawdownDurationSchema,
  PortfolioReturnsTimeCol,
  PortfolioReturnsSchema,
  MertonInvertSchema,
  StressGridSchema,
  VarHistoricalOptions,
  CvarOptions,
  SkewnessOptions,
  KurtosisOptions,
  CagrOptions,
  MaxDrawdownDurationOptions,
  PortfolioReturnsOptions,
  MertonInvertOptions,
  StressGridOptions,
} from "./types.ts";
import { ident } from "../../classify.ts";
import { fail } from "../../errors.ts";
import { given, takes } from "../../takes.ts";
import { dualFrame, requireCol, requireColOrConst, requireFrame, requirePrefix } from "../_cols.ts";
import {
  additiveRole,
  asFloatExpr,
  assertNoOnAndOrderBy,
  byListOf,
  isFrameLike,
  isPlainRecord,
  nonAdditiveRole,
  resolveByRole,
  resolvePackOrder,
  safeRoles,
  withOptionalRoles,
} from "../_shared.ts";
import { normCdf, normPdf } from "./bs.ts";
import { aggGuard, asc, count, lit, orderTimeCol, t, when } from "./helpers.ts";

// Tail Risk, Distribution Diagnostics, Lagged Portfolios, KMV Calibration & Stress Grid (decision 0132).

function tailQuantileLevel(confidence: number, caller: string): number {
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) {
    fail("E-TYPE", `${caller}({ confidence }) must be a finite number strictly in (0, 1), got ${String(confidence)}.`);
  }
  const p = Number((1 - confidence).toPrecision(12));
  return p > 0 && p < 1 ? p : 1 - confidence;
}

/**
 * Historical Value-at-Risk aggregate reduction at `confidence` (default `0.95`, i.e. 5th-percentile tail):
 * - `sign: "loss"` (default): positive loss magnitude `-quantile(1 - confidence)`
 * - `sign: "return"`: signed return `quantile(1 - confidence)`.
 */
export const varHistorical: (opts: VarHistoricalOptions) => Agg<TFloat, true> = /* @__PURE__ */ takes(
  "qf.varHistorical",
  "1 returns confidence sign approx",
  (opts: VarHistoricalOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.varHistorical() takes an options record.");
    const ret = asFloatExpr(opts.returns, "returns").nanToNull() as unknown as QfFloatExpr;
    const p = tailQuantileLevel(opts.confidence ?? 0.95, "qf.varHistorical");
    const sign = opts.sign ?? "loss";
    if (sign !== "loss" && sign !== "return") {
      fail("E-TYPE", `qf.varHistorical({ sign }) must be "loss" or "return", got ${JSON.stringify(sign)}.`);
    }
    if (opts.approx !== undefined && typeof opts.approx !== "boolean") {
      fail("E-TYPE", `qf.varHistorical({ approx }) must be a boolean, got ${String(opts.approx)}.`);
    }
    const q = opts.approx !== undefined ? ret.quantile(p, { approx: opts.approx }) : ret.quantile(p);
    return (sign === "loss" ? q.neg() : q) as unknown as Agg<TFloat, true>;
  },
);

/**
 * Historical Expected Shortfall / Conditional Value-at-Risk (`CVaR`) `FrameFn`:
 * computes empirical VaR threshold `quantile(1 - confidence)` per group (defaulting `by` from declared `entityKeys`,
 * or pass `by: []` for ungrouped) via a single-scan window pass, then aggregates `<prefix>var`, `<prefix>cvar`
 * (conditional mean of returns `<= threshold`), and `<prefix>tail_obs` in 100% pure ClickHouse SQL (zero nested aggregates, zero CTE rescans).
 */
export const cvar: {
  <
    F extends FrameLike,
    const K extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const Prefix extends string = "",
  >(
    frame: F,
    opts: CvarOptions<SchemaOfFrame<F>, K, never, Prefix> & { readonly by: readonly [] },
  ): SameFrame<F, CvarSchema<SchemaOfFrame<F>, never, Prefix>>;
  <
    F extends FrameLike,
    const K extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const By extends keyof SchemaOfFrame<F> & string = never,
    const Prefix extends string = "",
  >(
    frame: F,
    opts: CvarOptions<SchemaOfFrame<F>, K, By, Prefix>,
  ): SameFrame<
    F,
    CvarSchema<
      SchemaOfFrame<F>,
      [By] extends [never] ? (keyof SchemaOfFrame<F> & EntityKeysOfFrame<F>) : By,
      Prefix
    >
  >;
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const By extends keyof S & string = never,
    const Prefix extends string = "",
  >(
    opts: CvarOptions<S, K, By, Prefix>,
  ): FrameFn<S, CvarSchema<S, By, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "qf.cvar",
  "returns confidence sign by threshold approx prefix",
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const By extends keyof S & string = never,
    const Prefix extends string = "",
  >(
    opts: CvarOptions<S, K, By, Prefix>,
  ): FrameFn<S, CvarSchema<S, By, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.cvar() takes an options record.");
    const retCol = ident(opts.returns);
    const sign = opts.sign ?? "loss";
    if (sign !== "loss" && sign !== "return") {
      fail("E-TYPE", `qf.cvar({ sign }) must be "loss" or "return", got ${JSON.stringify(sign)}.`);
    }
    const hasThreshold = opts.threshold !== undefined;
    if (hasThreshold && (typeof opts.threshold !== "number" || !Number.isFinite(opts.threshold))) {
      fail("E-TYPE", `qf.cvar({ threshold }) must be a finite number, got ${String(opts.threshold)}.`);
    }
    const p = hasThreshold ? 0.05 : tailQuantileLevel(opts.confidence ?? 0.95, "qf.cvar");
    if (opts.approx !== undefined && typeof opts.approx !== "boolean") {
      fail("E-TYPE", `qf.cvar({ approx }) must be a boolean, got ${String(opts.approx)}.`);
    }
    if (opts.by !== undefined) byListOf(opts.by as string | readonly string[]);
    const prefix = requirePrefix(opts.prefix, "qf.cvar");
    const varOut = ident(`${prefix}var`);
    const cvarOut = ident(`${prefix}cvar`);
    const tailObsOut = ident(`${prefix}tail_obs`);

    const sRet = "__qf_cvar_ret";
    const sQ = "__qf_cvar_q";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.cvar");
      requireCol(frame, retCol, { numeric: true, caller: "qf.cvar", label: "returns" });
      const byList = resolveByRole(frame, opts.by as string | readonly string[] | undefined);
      for (const c of byList) requireCol(frame, c, { caller: "qf.cvar", label: "by" });

      let staged = frame.untyped().assign((r) => ({
        [sRet]: r[retCol]!.cast(t.Float64).nanToNull(),
      }));

      const cvarMeasures = Object.freeze([
        Object.freeze([varOut, nonAdditiveRole("Value-at-Risk (VaR) is sub-additive and cannot be summed or averaged across groups.")] as const),
        Object.freeze([cvarOut, nonAdditiveRole("Conditional Value-at-Risk (CVaR / Expected Shortfall) cannot be summed or averaged across groups.")] as const),
        Object.freeze([tailObsOut, additiveRole()] as const),
      ]);

      if (hasThreshold) {
        const thresh = opts.threshold!;
        const aggBuilder = (r: Readonly<Record<string, any>>) => {
          const x = r[sRet]!.cast(t.Float64);
          const qExpr = lit(thresh, t.Float64);
          const inTail = x.notNull().and(x.le(qExpr));
          const rawVar = qExpr.min().where(x.notNull());
          const rawCvar = x.mean().where(inTail);
          return {
            [varOut]: sign === "loss" ? rawVar.neg() : rawVar,
            [cvarOut]: sign === "loss" ? rawCvar.neg() : rawCvar,
            [tailObsOut]: count().where(inTail),
          };
        };
        const out = staged.groupBy(byList).agg(aggBuilder);
        return withOptionalRoles(out, { measures: cvarMeasures }).typed<CvarSchema<S, By, Prefix>>();
      }

      staged = staged.assign((r) => {
        const x = r[sRet]!.cast(t.Float64);
        const qAgg = opts.approx !== undefined ? x.quantile(p, { approx: opts.approx }) : x.quantile(p);
        return {
          [sQ]: byList.length > 0 ? qAgg.over({ by: byList }) : qAgg.over(),
        };
      });

      const aggBuilder = (r: Readonly<Record<string, any>>) => {
        const x = r[sRet]!.cast(t.Float64);
        const q = r[sQ]!.cast(t.Float64);
        const inTail = x.notNull().and(q.notNull()).and(x.le(q));
        const rawVar = q.min().where(x.notNull());
        const rawCvar = x.mean().where(inTail);
        return {
          [varOut]: sign === "loss" ? rawVar.neg() : rawVar,
          [cvarOut]: sign === "loss" ? rawCvar.neg() : rawCvar,
          [tailObsOut]: count().where(inTail),
        };
      };
      const out = staged.groupBy(byList).agg(aggBuilder);
      return withOptionalRoles(out, { measures: cvarMeasures }).typed<CvarSchema<S, By, Prefix>>();
    }) as FrameFn<S, CvarSchema<S, By, Prefix>>;
  },
);

function momentStats(opts: SkewnessOptions, caller: string) {
  const x = asFloatExpr(opts.returns, "returns").nanToNull() as unknown as QfFloatExpr;
  const anchor = opts.anchor !== undefined ? (asFloatExpr(opts.anchor, "anchor").nanToNull() as unknown as QfFloatExpr) : undefined;
  const bias = opts.bias ?? true;
  if (typeof bias !== "boolean") {
    fail("E-TYPE", `${caller}({ bias }) must be a boolean, got ${String(bias)}.`);
  }
  const d = (anchor !== undefined ? x.sub(anchor).nanToNull() : x) as unknown as QfFloatExpr;
  const n = count().where(d.notNull());
  const mu1 = d.mean();
  const v = d.var({ ddof: 0 });
  const s = d.std({ ddof: 0 });
  const d2 = d.mul(d) as unknown as QfFloatExpr;
  const mu3 = d.cov(d2, { ddof: 0 }).sub(mu1.mul(v).mul(2));
  return { bias, n, mu1, v, s, d2, mu3 };
}

/**
 * Moment skewness aggregate reduction in pure single-pass core ClickHouse SQL:
 * computes centered `mu3 = cov(d, d^2) - 2*mean(d)*var(d)` (where `d = returns - anchor` when `anchor` is
 * supplied) so raw `x^3` cancellation is avoided. Supports population `g1` (`bias: true`, default) and
 * sample bias-corrected `G1 = sqrt(n*(n-1))/(n-2) * g1` (`bias: false`, matching `scipy.stats.skew`).
 * Returns `NULL` when fewer than 3 non-null observations exist or relative spread is zero.
 */
export const skewness: (opts: SkewnessOptions) => Agg<TFloat, true> = /* @__PURE__ */ takes(
  "qf.skewness",
  "1 returns bias anchor",
  (opts: SkewnessOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.skewness() takes an options record.");
    const { bias, n, mu1, s, mu3 } = momentStats(opts, "qf.skewness");
    const g1 = mu3.div(s.mul(s).mul(s));
    const nf = n.cast(t.Float64);
    const expr = bias ? g1 : g1.mul(nf.mul(nf.sub(1)).sqrt().div(nf.sub(2)));
    return aggGuard(n.ge(3).and(s.gt(0)).and(s.gt(mu1.abs().mul(1e-14))), expr);
  },
);

/**
 * Moment kurtosis aggregate reduction in pure single-pass core ClickHouse SQL:
 * computes centered `mu4 = var(d^2) - 4*mean(d)*mu3 - 4*mean(d)^2*var(d) + var(d)^2` (where
 * `d = returns - anchor` when `anchor` is supplied). Supports excess kurtosis (`excess: true`, default) vs
 * Pearson raw (`excess: false`), and population (`bias: true`, default) vs sample bias-corrected `G2`
 * (`bias: false`, matching `scipy.stats.kurtosis` / pandas).
 * Returns `NULL` when fewer than 4 non-null observations exist or relative spread is zero.
 */
export const kurtosis: (opts: KurtosisOptions) => Agg<TFloat, true> = /* @__PURE__ */ takes(
  "qf.kurtosis",
  "1 returns excess bias anchor",
  (opts: KurtosisOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.kurtosis() takes an options record.");
    const excess = opts.excess ?? true;
    if (typeof excess !== "boolean") {
      fail("E-TYPE", `qf.kurtosis({ excess }) must be a boolean, got ${String(excess)}.`);
    }
    const { bias, n, mu1, v, s, d2, mu3 } = momentStats(opts, "qf.kurtosis");
    const mu4 = d2
      .var({ ddof: 0 })
      .sub(mu1.mul(mu3).mul(4))
      .sub(mu1.mul(mu1).mul(v).mul(4))
      .add(v.mul(v));
    const raw = mu4.div(v.mul(v));
    let expr: unknown;
    if (bias) {
      expr = excess ? raw.sub(3) : raw;
    } else {
      const nf = n.cast(t.Float64);
      const nm1 = nf.sub(1);
      const g2 = nf.mul(nf).sub(1).mul(raw).sub(nm1.mul(nm1).mul(3)).div(nf.sub(2).mul(nf.sub(3)));
      expr = excess ? g2 : g2.add(3);
    }
    return aggGuard(n.ge(4).and(v.gt(0)).and(s.gt(mu1.abs().mul(1e-14))), expr);
  },
);

/**
 * Geometric Compound Annual Growth Rate (`CAGR`) aggregate reduction:
 * `exp(mean(ln(1 + r)) * annualize) - 1` (default `annualize = 252`).
 * Returns `NULL` if any non-null observation satisfies `1 + r <= 0` or if all observations are `NULL`.
 */
export const cagr: (opts: CagrOptions) => Agg<TFloat, true> = /* @__PURE__ */ takes(
  "qf.cagr",
  "1 returns annualize",
  (opts: CagrOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.cagr() takes an options record.");
    const x = asFloatExpr(opts.returns, "returns").nanToNull() as unknown as QfFloatExpr;
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.cagr({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const onePlus = x.add(1) as unknown as QfFloatExpr;
    const validRow = x.notNull().and(onePlus.gt(0));
    const safeGross = when([[validRow, onePlus]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const logGross = when([[validRow, safeGross.ln()]], null) as unknown as QfFloatExpr;
    const bad = count().where(x.notNull().and(onePlus.le(0)));
    return aggGuard(bad.eq(0), logGross.mean().mul(annualize).exp().sub(1));
  },
);

/**
 * Causal drawdown duration transform tracking consecutive bars underwater since the most recent running peak (`cumMax`):
 * emits `<prefix>underwater_bars` (`0` whenever `value >= peak`, incrementing by 1 each bar below peak) and
 * `<prefix>max_underwater_bars` (running maximum of `underwater_bars`).
 * Certified causal by `checkCausal()`.
 */
export const maxDrawdownDuration: {
  <
    F extends FrameLike,
    const K extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const Prefix extends string = "",
  >(
    frame: F,
    opts: MaxDrawdownDurationOptions<SchemaOfFrame<F>, K, Prefix>,
  ): SameFrame<F, MaxDrawdownDurationSchema<SchemaOfFrame<F>, Prefix>>;
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
  >(
    opts: MaxDrawdownDurationOptions<S, K, Prefix>,
  ): FrameFn<S, MaxDrawdownDurationSchema<S, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "qf.maxDrawdownDuration",
  "value on by orderBy prefix",
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
  >(
    opts: MaxDrawdownDurationOptions<S, K, Prefix>,
  ): FrameFn<S, MaxDrawdownDurationSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.maxDrawdownDuration() takes an options record.");
    assertNoOnAndOrderBy("qf.maxDrawdownDuration", opts.on, opts.orderBy);
    const valCol = ident(opts.value);
    const prefix = requirePrefix(opts.prefix, "qf.maxDrawdownDuration");
    const uwCol = ident(`${prefix}underwater_bars`);
    const maxUwCol = ident(`${prefix}max_underwater_bars`);
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;

    const sV = "__qf_mdd_v";
    const sIdx = "__qf_mdd_idx";
    const sPk = "__qf_mdd_pk";
    const sPkIdx = "__qf_mdd_pk_idx";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.maxDrawdownDuration");
      requireCol(frame, valCol, { numeric: true, caller: "qf.maxDrawdownDuration", label: "value" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.maxDrawdownDuration", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "qf.maxDrawdownDuration", label: "on" });
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const cumOpts = {
        ...(byList ? { by: byList } : {}),
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
      };
      const out = frame
        .untyped()
        .assign((r) => ({
          [sV]: r[valCol]!.cast(t.Float64).nanToNull(),
          [sIdx]: lit(1, t.Int64).sum().cum(cumOpts as never),
        }))
        .assign((r) => ({
          [sPk]: r[sV]!.cast(t.Float64).max().cum(cumOpts as never),
        }))
        .assign((r) => {
          const v = r[sV]!.cast(t.Float64);
          const pk = r[sPk]!.cast(t.Float64);
          const idx = r[sIdx]!.cast(t.Int64);
          return {
            [sPkIdx]: when([[v.notNull().and(pk.notNull()).and(v.ge(pk)), idx]], null).max().cum(cumOpts as never),
          };
        })
        .assign((r) => {
          const v = r[sV]!.cast(t.Float64);
          const idx = r[sIdx]!.cast(t.Int64);
          const pkIdx = r[sPkIdx]!.cast(t.Int64);
          return {
            [uwCol]: when([[v.notNull().and(pkIdx.notNull()), idx.sub(pkIdx)]], null),
          };
        })
        .assign((r) => ({
          [maxUwCol]: r[uwCol]!.cast(t.Int64).max().cum(cumOpts as never),
        }))
        .drop(sV, sIdx, sPk, sPkIdx);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([uwCol, nonAdditiveRole("Underwater drawdown duration cannot be summed across bars.")] as const),
          Object.freeze([maxUwCol, nonAdditiveRole("Running maximum drawdown duration cannot be summed or averaged.")] as const),
        ]),
      }).typed<MaxDrawdownDurationSchema<S, Prefix>>();
    }) as FrameFn<S, MaxDrawdownDurationSchema<S, Prefix>>;
  },
);

/**
 * Causal multi-asset lagged portfolio construction & realized risk audit (`spec/financial-packs.md §3.3`, decision 0132):
 * shifts per-asset `weight` by `lagWeights` (default `1` to prevent same-bar execution lookahead), computes per-asset
 * one-way turnover `|w_exec_t - w_exec_{t-1}|` (`0` on the first executed bar), aggregates cross-sectionally by time
 * into `<prefix>gross_return`, `<prefix>turnover`, `<prefix>cost`, `<prefix>net_return`, compounded `<prefix>nav`
 * (from `baseNav`, default `100`), and `<prefix>gross_leverage`.
 *
 * When `volRows` is supplied, also computes causal rolling annualized `<prefix>realized_vol` and
 * `<prefix>diversification_ratio = sum(|w_exec_i| * vol_i) / realized_vol` (directly auditing `volTargetWeights`'s
 * diagonal zero-correlation volatility proxy). Certified causal by `checkCausal()`.
 */
export const portfolioReturns: {
  <
    F extends FrameLike,
    const Ret extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const W extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const On extends TemporalKey<SchemaOfFrame<F>> | undefined = undefined,
    const Order extends OrderSpec | undefined = undefined,
    const Prefix extends string = "",
    const VolRows extends number | undefined = undefined,
    const Asset extends keyof SchemaOfFrame<F> & string = keyof SchemaOfFrame<F> & string,
  >(
    frame: F,
    opts: PortfolioReturnsOptions<SchemaOfFrame<F>, Ret, W, On, Order, never, Prefix, VolRows, Asset> & {
      readonly by: readonly [];
    },
  ): SameFrame<
    F,
    PortfolioReturnsSchema<
      SchemaOfFrame<F>,
      PortfolioReturnsTimeCol<SchemaOfFrame<F>, On, Order>,
      never,
      Prefix,
      [VolRows] extends [number] ? true : false
    >
  >;
  <
    F extends FrameLike,
    const Ret extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const W extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const On extends TemporalKey<SchemaOfFrame<F>> | undefined = undefined,
    const Order extends OrderSpec | undefined = undefined,
    const By extends keyof SchemaOfFrame<F> & string = never,
    const Prefix extends string = "",
    const VolRows extends number | undefined = undefined,
    const Asset extends keyof SchemaOfFrame<F> & string = keyof SchemaOfFrame<F> & string,
  >(
    frame: F,
    opts: PortfolioReturnsOptions<SchemaOfFrame<F>, Ret, W, On, Order, By, Prefix, VolRows, Asset>,
  ): SameFrame<
    F,
    PortfolioReturnsSchema<
      SchemaOfFrame<F>,
      PortfolioReturnsTimeCol<SchemaOfFrame<F>, On, Order>,
      [By] extends [never]
        ? Exclude<keyof SchemaOfFrame<F> & EntityKeysOfFrame<F>, Asset>
        : Exclude<By, Asset>,
      Prefix,
      [VolRows] extends [number] ? true : false
    >
  >;
  <
    S extends Schema = DynamicSchema,
    const Ret extends NumericKey<S> = NumericKey<S>,
    const W extends NumericKey<S> = NumericKey<S>,
    const On extends TemporalKey<S> | undefined = undefined,
    const Order extends OrderSpec | undefined = undefined,
    const By extends keyof S & string = never,
    const Prefix extends string = "",
    const VolRows extends number | undefined = undefined,
  >(
    opts: PortfolioReturnsOptions<S, Ret, W, On, Order, By, Prefix, VolRows>,
  ): FrameFn<
    S,
    PortfolioReturnsSchema<S, PortfolioReturnsTimeCol<S, On, Order>, By, Prefix, [VolRows] extends [number] ? true : false>
  >;
} = /* @__PURE__ */ dualFrame(
  "qf.portfolioReturns",
  "returns weight asset on by orderBy lagWeights costBps baseNav volRows minPeriods ddof annualize prefix",
  <
    S extends Schema = DynamicSchema,
    const Ret extends NumericKey<S> = NumericKey<S>,
    const W extends NumericKey<S> = NumericKey<S>,
    const On extends TemporalKey<S> | undefined = undefined,
    const Order extends OrderSpec | undefined = undefined,
    const By extends keyof S & string = never,
    const Prefix extends string = "",
    const VolRows extends number | undefined = undefined,
  >(
    opts: PortfolioReturnsOptions<S, Ret, W, On, Order, By, Prefix, VolRows>,
  ): FrameFn<
    S,
    PortfolioReturnsSchema<S, PortfolioReturnsTimeCol<S, On, Order>, By, Prefix, [VolRows] extends [number] ? true : false>
  > => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.portfolioReturns() takes an options record.");
    assertNoOnAndOrderBy("qf.portfolioReturns", opts.on, opts.orderBy);
    const retCol = ident(opts.returns);
    const weightCol = ident(opts.weight);
    const assetList = Array.isArray(opts.asset) ? opts.asset.map(ident) : [ident(opts.asset as string)];
    if (assetList.length === 0) fail("E-TYPE", "qf.portfolioReturns({ asset }) requires at least one asset key column.");
    if (opts.by !== undefined) byListOf(opts.by as string | readonly string[]);

    const lagWeights = opts.lagWeights ?? 1;
    if (!Number.isSafeInteger(lagWeights) || lagWeights < 0) {
      fail("E-TYPE", `qf.portfolioReturns({ lagWeights }) must be a non-negative integer, got ${String(lagWeights)}.`);
    }
    const costBps = opts.costBps ?? 0;
    if (typeof costBps !== "number" || !Number.isFinite(costBps) || costBps < 0) {
      fail("E-TYPE", `qf.portfolioReturns({ costBps }) must be a non-negative finite number, got ${String(costBps)}.`);
    }
    const baseNav = opts.baseNav ?? 100;
    if (typeof baseNav !== "number" || !Number.isFinite(baseNav) || baseNav <= 0) {
      fail("E-TYPE", `qf.portfolioReturns({ baseNav }) must be a positive finite number, got ${String(baseNav)}.`);
    }
    const volRows = opts.volRows;
    if (volRows !== undefined && (!Number.isSafeInteger(volRows) || volRows < 2)) {
      fail("E-TYPE", `qf.portfolioReturns({ volRows }) must be an integer >= 2, got ${String(volRows)}.`);
    }
    const minPeriods = opts.minPeriods ?? 2;
    if (!Number.isSafeInteger(minPeriods) || minPeriods < 2) {
      fail("E-TYPE", `qf.portfolioReturns({ minPeriods }) must be an integer >= 2, got ${String(minPeriods)}.`);
    }
    const ddof = opts.ddof ?? 1;
    if (ddof !== 0 && ddof !== 1) {
      fail("E-TYPE", `qf.portfolioReturns({ ddof }) must be 0 or 1, got ${String(ddof)}.`);
    }
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.portfolioReturns({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }

    const prefix = requirePrefix(opts.prefix, "qf.portfolioReturns");
    const grossCol = ident(`${prefix}gross_return`);
    const turnCol = ident(`${prefix}turnover`);
    const costCol = ident(`${prefix}cost`);
    const netCol = ident(`${prefix}net_return`);
    const navCol = ident(`${prefix}nav`);
    const levCol = ident(`${prefix}gross_leverage`);
    const rVolCol = ident(`${prefix}realized_vol`);
    const divRatioCol = ident(`${prefix}diversification_ratio`);

    const sRet = "__qf_pr_ret";
    const sWExec = "__qf_pr_wexec";
    const sWPrev = "__qf_pr_wprev";
    const sTurn = "__qf_pr_turn";
    const sContrib = "__qf_pr_contrib";
    const sAbsW = "__qf_pr_absw";
    const sAssetVol = "__qf_pr_avol";
    const sWVol = "__qf_pr_wvol";
    const sMissVol = "__qf_pr_mvol";
    const sWVolSum = "__qf_pr_wvol_sum";
    const sMissVolSum = "__qf_pr_mvol_sum";
    const sLogNet = "__qf_pr_lognet";
    const sWiped = "__qf_pr_wiped";
    const sCumLog = "__qf_pr_cumlog";
    const sCumWiped = "__qf_pr_cumwiped";

    const sqrtAnn = Math.sqrt(annualize);
    const costFactor = costBps / 10_000;
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.portfolioReturns");
      const timeCol = orderTimeCol(opts.orderBy, onCol, "qf.portfolioReturns()", frame);
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol, timeCol);
      const byList = resolveByRole(frame, opts.by as string | readonly string[] | undefined, assetList);
      const panelBy = [...new Set([...byList, ...assetList])];
      const groupKeys = [...byList, timeCol];

      requireCol(frame, retCol, { numeric: true, caller: "qf.portfolioReturns", label: "returns" });
      requireCol(frame, weightCol, { numeric: true, caller: "qf.portfolioReturns", label: "weight" });
      for (const c of assetList) requireCol(frame, c, { caller: "qf.portfolioReturns", label: "asset" });
      for (const c of byList) requireCol(frame, c, { caller: "qf.portfolioReturns", label: "by" });
      requireCol(frame, timeCol, { caller: "qf.portfolioReturns", label: opts.on !== undefined ? "on" : "orderBy" });

      let u = frame.untyped();
      const curRoles = safeRoles(u);
      const existingEt = curRoles?.roles.eventTime;
      if (existingEt === undefined || (existingEt === timeCol && curRoles?.inferred.includes("eventTime"))) {
        u = withOptionalRoles(u, { eventTime: timeCol });
      }

      const panelScope = { by: panelBy, orderBy: orderSpec };
      u = u
        .assign((r) => {
          const ret = r[retCol]!.cast(t.Float64).nanToNull();
          const w = r[weightCol]!.cast(t.Float64).nanToNull();
          return {
            [sRet]: ret,
            [sWExec]: lagWeights > 0 ? w.shift(lagWeights, panelScope as never) : w,
          };
        })
        .assign((r) => ({
          [sWPrev]: r[sWExec]!.cast(t.Float64).shift(1, panelScope as never),
          ...(volRows !== undefined
            ? {
                [sAssetVol]: r[sRet]!
                  .cast(t.Float64)
                  .std({ ddof })
                  .roll({ rows: volRows, by: panelBy, orderBy: orderSpec, minPeriods } as never)
                  .mul(sqrtAnn),
              }
            : {}),
        }))
        .assign((r) => {
          const ret = r[sRet]!.cast(t.Float64);
          const w = r[sWExec]!.cast(t.Float64);
          const wPrev = r[sWPrev]!.cast(t.Float64);
          const absW = when([[w.notNull(), w.abs()]], null);
          const turn = when(
            [
              [w.notNull().and(wPrev.notNull()), w.sub(wPrev).abs()],
              [w.notNull(), lit(0, t.Float64)],
            ],
            null,
          );
          const contrib = when([[w.notNull().and(ret.notNull()), w.mul(ret)]], null);
          const out: Record<string, C.RowValue> = { [sTurn]: turn, [sContrib]: contrib, [sAbsW]: absW };
          if (volRows !== undefined) {
            const av = r[sAssetVol]!.cast(t.Float64);
            out[sWVol] = when([[absW.notNull().and(av.notNull()), absW.mul(av)]], null);
            out[sMissVol] = when([[absW.notNull().and(av.isNull()), lit(1, t.Int64)]], lit(0, t.Int64));
          }
          return out;
        });

      const portOrder = [asc(timeCol)];
      const portScope = { ...(byList.length > 0 ? { by: byList } : {}), orderBy: portOrder };

      const port = u
        .groupBy(groupKeys)
        .agg((r) => ({
          [grossCol]: r[sContrib]!.cast(t.Float64).sumOrNull(),
          [turnCol]: r[sTurn]!.cast(t.Float64).sumOrNull(),
          [levCol]: r[sAbsW]!.cast(t.Float64).sumOrNull(),
          ...(volRows !== undefined
            ? {
                [sWVolSum]: r[sWVol]!.cast(t.Float64).sumOrNull(),
                [sMissVolSum]: r[sMissVol]!.cast(t.Int64).sum(),
              }
            : {}),
        }))
        .assign((r) => {
          const g = r[grossCol]!.cast(t.Float64);
          const turn = r[turnCol]!.cast(t.Float64);
          const cost = when([[turn.notNull(), turn.mul(costFactor)]], null);
          return {
            [costCol]: cost,
            [netCol]: when([[g.notNull().and(cost.notNull()), g.sub(cost)]], null),
          };
        })
        .assign((r) => {
          const net = r[netCol]!.cast(t.Float64);
          const onePlus = net.add(1);
          const validGross = net.notNull().and(onePlus.gt(0));
          const safeGross = when([[validGross, onePlus]], lit(1, t.Float64));
          return {
            [sLogNet]: when([[validGross, safeGross.ln()]], lit(0, t.Float64)),
            [sWiped]: when([[net.notNull().and(onePlus.le(0)), lit(1, t.Int64)]], lit(0, t.Int64)),
          };
        })
        .assign((r) => ({
          [sCumLog]: r[sLogNet]!.cast(t.Float64).sum().cum(portScope as never),
          [sCumWiped]: r[sWiped]!.cast(t.Int64).sum().cum(portScope as never),
          ...(volRows !== undefined
            ? {
                [rVolCol]: r[netCol]!
                  .cast(t.Float64)
                  .std({ ddof })
                  .roll({ rows: volRows, ...portScope, minPeriods } as never)
                  .mul(sqrtAnn),
              }
            : {}),
        }))
        .assign((r) => {
          const cl = r[sCumLog]!.cast(t.Float64);
          const cw = r[sCumWiped]!.cast(t.Int64);
          const navExpr = when([[cw.eq(0), cl.exp().mul(baseNav)]], null);
          const out: Record<string, C.RowValue> = { [navCol]: navExpr };
          if (volRows !== undefined) {
            const wvs = r[sWVolSum]!.cast(t.Float64);
            const mvs = r[sMissVolSum]!.cast(t.Int64);
            const rv = r[rVolCol]!.cast(t.Float64);
            out[divRatioCol] = when([[mvs.eq(0).and(wvs.notNull()).and(rv.notNull()).and(rv.gt(0)), wvs.div(rv)]], null);
          }
          return out;
        });

      const dropCols = [sLogNet, sWiped, sCumLog, sCumWiped];
      if (volRows !== undefined) dropCols.push(sWVolSum, sMissVolSum);
      const selectOrder = [
        ...groupKeys,
        grossCol,
        turnCol,
        costCol,
        netCol,
        navCol,
        levCol,
        ...(volRows !== undefined ? [rVolCol, divRatioCol] : []),
      ];

      const portMeasures: (readonly [string, Measure])[] = [
        Object.freeze([navCol, nonAdditiveRole("Portfolio NAV level cannot be summed across bars.")] as const),
        Object.freeze([levCol, nonAdditiveRole("Portfolio gross leverage cannot be summed across bars.")] as const),
      ];
      if (volRows !== undefined) {
        portMeasures.push(
          Object.freeze([rVolCol, nonAdditiveRole("Portfolio realized volatility cannot be summed or averaged.")] as const),
          Object.freeze([divRatioCol, nonAdditiveRole("Portfolio diversification ratio cannot be summed or averaged.")] as const),
        );
      }

      return withOptionalRoles(
        port.drop(...dropCols).select(...selectOrder),
        {
          eventTime: timeCol,
          ...(byList.length > 0 ? { entityKeys: Object.freeze([...byList]) } : {}),
          uniqueOrder: true as const,
          measures: Object.freeze(portMeasures),
        },
      )
        .typed<
          PortfolioReturnsSchema<
            S,
            PortfolioReturnsTimeCol<S, On, Order>,
            By,
            Prefix,
            [VolRows] extends [number] ? true : false
          >
        >();
    }) as FrameFn<
      S,
      PortfolioReturnsSchema<
        S,
        PortfolioReturnsTimeCol<S, On, Order>,
        By,
        Prefix,
        [VolRows] extends [number] ? true : false
      >
    >;
  },
);

/**
 * KMV / Merton (1974) structural credit calibration (`spec/financial-packs.md §3.2`, decision 0132):
 * inverts observable firm equity value `E` and equity volatility `sigma_E` (given debt barrier `D`, risk-free rate `r`,
 * and horizon `T`) into unobservable firm asset value `V` and asset volatility `sigma_V` via staged safeguarded
 * 2D Newton-Raphson (with BSM fixed-point fallback) so AST size grows strictly linearly O(iterations) (L13).
 *
 * Emits `<prefix>asset_value`, `<prefix>asset_vol`, `<prefix>distance_to_default`, `<prefix>risk_neutral_pd`,
 * and `<prefix>converged` (respecting `nullOnNonConverged`, default `true`).
 */
export const mertonInvert: {
  <F extends FrameLike, const Prefix extends string = "">(
    frame: F,
    opts: MertonInvertOptions<Prefix>,
  ): SameFrame<F, MertonInvertSchema<SchemaOfFrame<F>, Prefix>>;
  <S extends Schema = DynamicSchema, const Prefix extends string = "">(
    opts: MertonInvertOptions<Prefix>,
  ): FrameFn<S, MertonInvertSchema<S, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "qf.mertonInvert",
  "equityValue equityVol debt rate time drift iterations tolerance minVol maxVol nullOnNonConverged prefix",
  <
    S extends Schema = DynamicSchema,
    const Prefix extends string = "",
  >(
    opts: MertonInvertOptions<Prefix>,
  ): FrameFn<S, MertonInvertSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.mertonInvert() takes an options record.");
    const iterations = opts.iterations ?? 8;
    if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 16) {
      fail("E-TYPE", `qf.mertonInvert({ iterations }) must be an integer between 1 and 16, got ${String(iterations)}.`);
    }
    const tolerance = opts.tolerance ?? 1e-8;
    if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance <= 0) {
      fail("E-TYPE", `qf.mertonInvert({ tolerance }) must be a positive finite number, got ${String(tolerance)}.`);
    }
    const minVol = opts.minVol ?? 1e-4;
    const maxVol = opts.maxVol ?? 5.0;
    if (typeof minVol !== "number" || !Number.isFinite(minVol) || minVol <= 0) {
      fail("E-TYPE", `qf.mertonInvert({ minVol }) must be a positive finite number, got ${String(minVol)}.`);
    }
    if (typeof maxVol !== "number" || !Number.isFinite(maxVol) || maxVol <= minVol) {
      fail("E-TYPE", `qf.mertonInvert({ maxVol }) must be a finite number > minVol, got ${String(maxVol)}.`);
    }
    const nullOnNonConverged = opts.nullOnNonConverged ?? true;
    if (typeof nullOnNonConverged !== "boolean") {
      fail("E-TYPE", `qf.mertonInvert({ nullOnNonConverged }) must be a boolean, got ${typeof nullOnNonConverged}.`);
    }
    const prefix = requirePrefix(opts.prefix, "qf.mertonInvert");
    const outAssetVal = ident(`${prefix}asset_value`);
    const outAssetVol = ident(`${prefix}asset_vol`);
    const outDd = ident(`${prefix}distance_to_default`);
    const outPd = ident(`${prefix}risk_neutral_pd`);
    const outConv = ident(`${prefix}converged`);

    const colOf = (r: Readonly<Record<string, unknown>>, spec: string | number, label: string): QfFloatExpr =>
      asFloatExpr(typeof spec === "number" ? spec : (r[ident(spec)] as QfNumInput), label);
    const nonNullFlag = (r: Readonly<Record<string, unknown>>, spec: string | number) =>
      typeof spec === "number"
        ? lit(1, t.UInt8)
        : (r[ident(spec)] as unknown as { notNull(): { cast(type: unknown): unknown } }).notNull().cast(t.UInt8);

    const sE = "__qf_mi_e";
    const sSigE = "__qf_mi_se";
    const sD = "__qf_mi_d";
    const sR = "__qf_mi_r";
    const sMu = "__qf_mi_mu";
    const sT = "__qf_mi_t";
    const sSqrtT = "__qf_mi_st";
    const sDiscD = "__qf_mi_dd";
    const sTarget = "__qf_mi_tgt";
    const sV = "__qf_mi_v";
    const sSig = "__qf_mi_sv";
    const sD1 = "__qf_mi_d1";
    const sD2 = "__qf_mi_d2";
    const sNd1 = "__qf_mi_nd1";
    const sNd2 = "__qf_mi_nd2";
    const sPdf = "__qf_mi_pdf";
    const sValid = "__qf_mi_ok";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.mertonInvert");
      requireColOrConst(frame, opts.equityValue, { numeric: true, caller: "qf.mertonInvert", label: "equityValue" });
      requireColOrConst(frame, opts.equityVol, { numeric: true, caller: "qf.mertonInvert", label: "equityVol" });
      requireColOrConst(frame, opts.debt, { numeric: true, caller: "qf.mertonInvert", label: "debt" });
      requireColOrConst(frame, opts.rate, { numeric: true, caller: "qf.mertonInvert", label: "rate" });
      requireColOrConst(frame, opts.time, { numeric: true, caller: "qf.mertonInvert", label: "time" });
      if (opts.drift !== undefined) {
        requireColOrConst(frame, opts.drift, { numeric: true, caller: "qf.mertonInvert", label: "drift" });
      }

      // Keep loop state plain non-null Float64 with zero multiIf/AND short-circuit nodes inside iterations
      // so ClickHouse's New Analyzer never blows up its ActionsDAG across nested subqueries.
      let cur: Frame<DynamicSchema> = frame.untyped().assign((r) => {
        const rec = r as unknown as Readonly<Record<string, unknown>>;
        const E = colOf(rec, opts.equityValue, "equityValue").fillNull(0) as unknown as QfFloatExpr;
        const sigE = colOf(rec, opts.equityVol, "equityVol").fillNull(0) as unknown as QfFloatExpr;
        const D = colOf(rec, opts.debt, "debt").fillNull(0) as unknown as QfFloatExpr;
        const rate = colOf(rec, opts.rate, "rate").fillNull(0) as unknown as QfFloatExpr;
        const T = colOf(rec, opts.time, "time").fillNull(0) as unknown as QfFloatExpr;
        const mu = opts.drift !== undefined ? (colOf(rec, opts.drift, "drift").fillNull(0) as unknown as QfFloatExpr) : rate;
        const discD = D.mul(rate.mul(T).neg().exp()) as unknown as QfFloatExpr;
        const v0 = E.add(discD) as unknown as QfFloatExpr;
        const tgt = sigE.mul(E) as unknown as QfFloatExpr;
        return {
          [sE]: E,
          [sSigE]: sigE,
          [sD]: D,
          [sR]: rate,
          [sMu]: mu,
          [sT]: T,
          [sSqrtT]: T.sqrt(),
          [sDiscD]: discD,
          [sTarget]: tgt,
          [sV]: v0,
          [sSig]: tgt.div(v0),
        };
      });

      for (let iter = 0; iter < iterations; iter++) {
        cur = cur
          .assign((r) => {
            const V = r[sV]!.cast(t.Float64) as unknown as QfFloatExpr;
            const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
            const D = r[sD]!.cast(t.Float64) as unknown as QfFloatExpr;
            const rate = r[sR]!.cast(t.Float64) as unknown as QfFloatExpr;
            const T = r[sT]!.cast(t.Float64) as unknown as QfFloatExpr;
            const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
            const vst = sig.mul(st) as unknown as QfFloatExpr;
            const d1 = V.div(D).ln().add(rate.add(sig.mul(sig).mul(0.5)).mul(T)).div(vst) as unknown as QfFloatExpr;
            return { [sD1]: d1, [sD2]: d1.sub(vst) };
          })
          .assign((r) => {
            const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
            const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
            return {
              [sNd1]: normCdf(d1),
              [sNd2]: normCdf(d2),
              [sPdf]: normPdf(d1),
            };
          })
          .assign((r) => {
            const E = r[sE]!.cast(t.Float64) as unknown as QfFloatExpr;
            const discD = r[sDiscD]!.cast(t.Float64) as unknown as QfFloatExpr;
            const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
            const tgt = r[sTarget]!.cast(t.Float64) as unknown as QfFloatExpr;
            const V = r[sV]!.cast(t.Float64) as unknown as QfFloatExpr;
            const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
            const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
            const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
            const nd1 = r[sNd1]!.cast(t.Float64) as unknown as QfFloatExpr;
            const nd2 = r[sNd2]!.cast(t.Float64) as unknown as QfFloatExpr;
            const pdf = r[sPdf]!.cast(t.Float64) as unknown as QfFloatExpr;

            const f1 = V.mul(nd1).sub(discD.mul(nd2)).sub(E) as unknown as QfFloatExpr;
            const f2 = sig.mul(V).mul(nd1).sub(tgt) as unknown as QfFloatExpr;
            // Exact 2x2 Jacobian determinant: V * (N(d1)^2 - d1*N(d1)*phi(d1) - phi(d1)^2) > 0 strictly for all finite d1.
            const det = V.mul(nd1.mul(nd1).sub(d1.mul(nd1).mul(pdf)).sub(pdf.mul(pdf))) as unknown as QfFloatExpr;
            const dV = V.mul(nd1.sub(pdf.mul(d2))).mul(f1).sub(V.mul(pdf).mul(st).mul(f2)).div(det) as unknown as QfFloatExpr;
            const dSig = nd1.mul(f2).sub(sig.mul(nd1).add(pdf.div(st)).mul(f1)).div(det) as unknown as QfFloatExpr;
            return { [sV]: V.sub(dV), [sSig]: sig.sub(dSig) };
          });
      }

      const out = cur
        .assign((r) => {
          const V = r[sV]!.cast(t.Float64) as unknown as QfFloatExpr;
          const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
          const D = r[sD]!.cast(t.Float64) as unknown as QfFloatExpr;
          const rate = r[sR]!.cast(t.Float64) as unknown as QfFloatExpr;
          const T = r[sT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const vst = sig.mul(st) as unknown as QfFloatExpr;
          const d1 = V.div(D).ln().add(rate.add(sig.mul(sig).mul(0.5)).mul(T)).div(vst) as unknown as QfFloatExpr;
          return { [sD1]: d1, [sD2]: d1.sub(vst) };
        })
        .assign((r) => {
          const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
          return { [sNd1]: normCdf(d1), [sNd2]: normCdf(d2) };
        })
        .assign((r) => {
          const rec = r as unknown as Readonly<Record<string, unknown>>;
          const E = r[sE]!.cast(t.Float64) as unknown as QfFloatExpr;
          const sigE = r[sSigE]!.cast(t.Float64) as unknown as QfFloatExpr;
          const D = r[sD]!.cast(t.Float64) as unknown as QfFloatExpr;
          const rate = r[sR]!.cast(t.Float64) as unknown as QfFloatExpr;
          const mu = r[sMu]!.cast(t.Float64) as unknown as QfFloatExpr;
          const T = r[sT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const discD = r[sDiscD]!.cast(t.Float64) as unknown as QfFloatExpr;
          const V = r[sV]!.cast(t.Float64) as unknown as QfFloatExpr;
          const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
          const nd1 = r[sNd1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const nd2 = r[sNd2]!.cast(t.Float64) as unknown as QfFloatExpr;

          const eModel = V.mul(nd1).sub(discD.mul(nd2)) as unknown as QfFloatExpr;
          const sigEModel = nd1.mul(sig).mul(V).div(E) as unknown as QfFloatExpr;

          // Flat UInt8 indicator sum avoids ClickHouse short-circuit AND blowup across nested subqueries.
          const validSum = E.gt(0)
            .cast(t.UInt8)
            .add(sigE.gt(0).cast(t.UInt8))
            .add(D.gt(0).cast(t.UInt8))
            .add(T.gt(0).cast(t.UInt8))
            .add(rate.eq(rate).cast(t.UInt8))
            .add(mu.eq(mu).cast(t.UInt8))
            .add(nonNullFlag(rec, opts.rate) as never)
            .add((opts.drift !== undefined ? nonNullFlag(rec, opts.drift) : lit(1, t.UInt8)) as never);
          const convSum = validSum
            .add(V.gt(E).cast(t.UInt8))
            .add(sig.ge(minVol).cast(t.UInt8))
            .add(sig.le(maxVol).cast(t.UInt8))
            .add(eModel.sub(E).abs().div(E).le(tolerance).cast(t.UInt8))
            .add(sigEModel.sub(sigE).abs().le(tolerance).cast(t.UInt8));

          return {
            [sValid]: validSum.eq(8).fillNull(false),
            [outConv]: convSum.eq(13).fillNull(false),
          };
        })
        .assign((r) => {
          const D = r[sD]!.cast(t.Float64) as unknown as QfFloatExpr;
          const mu = r[sMu]!.cast(t.Float64) as unknown as QfFloatExpr;
          const T = r[sT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const V = r[sV]!.cast(t.Float64) as unknown as QfFloatExpr;
          const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
          const dd = V.div(D).ln().add(mu.sub(sig.mul(sig).mul(0.5)).mul(T)).div(sig.mul(st)) as unknown as QfFloatExpr;
          const rnPd = normCdf(d2.neg() as unknown as QfFloatExpr);
          const emitFlag = (nullOnNonConverged ? r[outConv]! : r[sValid]!) as unknown as Expr<TBool, false>;
          return {
            [outAssetVal]: when([[emitFlag, V]], null),
            [outAssetVol]: when([[emitFlag, sig]], null),
            [outDd]: when([[emitFlag, dd]], null),
            [outPd]: when([[emitFlag, rnPd]], null),
          };
        })
        .drop(sValid, sE, sSigE, sD, sR, sMu, sT, sSqrtT, sDiscD, sTarget, sV, sSig, sD1, sD2, sNd1, sNd2, sPdf);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([outAssetVal, nonAdditiveRole("Implied firm asset value is a point-in-time snapshot and cannot be summed across dates.")] as const),
          Object.freeze([outAssetVol, nonAdditiveRole("Implied firm asset volatility cannot be summed or averaged.")] as const),
          Object.freeze([outDd, nonAdditiveRole("Merton Distance-to-Default cannot be summed or averaged.")] as const),
          Object.freeze([outPd, nonAdditiveRole("Risk-neutral default probability cannot be summed or averaged.")] as const),
        ]),
      }).typed<MertonInvertSchema<S, Prefix>>();
    }) as FrameFn<S, MertonInvertSchema<S, Prefix>>;
  },
);

const STRESS_GRID_KEYS = [
  "scenario",
  "marketValue",
  "notional",
  "dv01",
  "convexity",
  "cs01",
  "spreadDuration",
  "delta",
  "gamma",
  "vega",
  "fxExposure",
  "rateShockBps",
  "spreadShockBps",
  "equityShockPct",
  "volShockPts",
  "fxShockPct",
  "by",
  "groupBy",
  "prefix",
  "suffix",
] as const;

function parseStressGridOptions(opts: StressGridOptions) {
  if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.stressGrid() takes an options record.");
  if (opts.by !== undefined && opts.groupBy !== undefined) {
    fail("E-TYPE", "qf.stressGrid() accepts at most one of `by` or `groupBy`.");
  }
  if (opts.marketValue !== undefined && opts.notional !== undefined) {
    fail("E-TYPE", "qf.stressGrid() accepts at most one of `marketValue` or `notional`.");
  }
  if (opts.cs01 !== undefined && opts.spreadDuration !== undefined) {
    fail("E-TYPE", "qf.stressGrid() accepts at most one of `cs01` or `spreadDuration`.");
  }
  const scenarioCol = opts.scenario !== undefined ? ident(opts.scenario) : "scenario";
  const mvCol = opts.marketValue !== undefined ? ident(opts.marketValue) : opts.notional !== undefined ? ident(opts.notional) : undefined;
  const dv01Col = opts.dv01 !== undefined ? ident(opts.dv01) : undefined;
  const convCol = opts.convexity !== undefined ? ident(opts.convexity) : undefined;
  const cs01Col = opts.cs01 !== undefined ? ident(opts.cs01) : undefined;
  const sdCol = opts.spreadDuration !== undefined ? ident(opts.spreadDuration) : undefined;
  const deltaCol = opts.delta !== undefined ? ident(opts.delta) : undefined;
  const gammaCol = opts.gamma !== undefined ? ident(opts.gamma) : undefined;
  const vegaCol = opts.vega !== undefined ? ident(opts.vega) : undefined;
  const fxExpCol = opts.fxExposure !== undefined ? ident(opts.fxExposure) : undefined;

  const rateShockCol = opts.rateShockBps !== undefined ? ident(opts.rateShockBps) : undefined;
  const spreadShockCol = opts.spreadShockBps !== undefined ? ident(opts.spreadShockBps) : undefined;
  const eqShockCol = opts.equityShockPct !== undefined ? ident(opts.equityShockPct) : undefined;
  const volShockCol = opts.volShockPts !== undefined ? ident(opts.volShockPts) : undefined;
  const fxShockCol = opts.fxShockPct !== undefined ? ident(opts.fxShockPct) : undefined;

  if (mvCol === undefined && (convCol !== undefined || sdCol !== undefined || deltaCol !== undefined || gammaCol !== undefined)) {
    fail(
      "E-TYPE",
      "qf.stressGrid() requires `marketValue` (or `notional`) when using `convexity`, `spreadDuration`, `delta`, or `gamma`.",
    );
  }

  const groupByList = byListOf((opts.by ?? opts.groupBy) as string | readonly string[] | undefined);
  const prefix = requirePrefix(opts.prefix, "qf.stressGrid");
  const suffix = opts.suffix ?? "_scenario";
  return {
    scenarioCol,
    mvCol,
    dv01Col,
    convCol,
    cs01Col,
    sdCol,
    deltaCol,
    gammaCol,
    vegaCol,
    fxExpCol,
    rateShockCol,
    spreadShockCol,
    eqShockCol,
    volShockCol,
    fxShockCol,
    groupByList,
    prefix,
    suffix,
  };
}

function buildStressGrid<
  L extends AnyFrame,
  R extends AnyFrame,
  const GroupBy extends string | undefined = undefined,
  const Prefix extends string = "",
  const RS extends string = "_scenario",
>(
  holdings: L,
  scenarios: R,
  opts: StressGridOptions<GroupBy, Prefix, RS>,
): Frame<StressGridSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, GroupBy, Prefix, RS>> {
  requireFrame(holdings, "qf.stressGrid", "holdings");
  requireFrame(scenarios, "qf.stressGrid", "scenarios");
  const {
    scenarioCol,
    mvCol,
    dv01Col,
    convCol,
    cs01Col,
    sdCol,
    deltaCol,
    gammaCol,
    vegaCol,
    fxExpCol,
    rateShockCol,
    spreadShockCol,
    eqShockCol,
    volShockCol,
    fxShockCol,
    groupByList,
    prefix,
    suffix,
  } = parseStressGridOptions(opts);

  requireCol(scenarios, scenarioCol, { caller: "qf.stressGrid", label: "scenario" });
  if (mvCol !== undefined) requireCol(holdings, mvCol, { numeric: true, caller: "qf.stressGrid", label: opts.marketValue ? "marketValue" : "notional" });
  if (dv01Col !== undefined) requireCol(holdings, dv01Col, { numeric: true, caller: "qf.stressGrid", label: "dv01" });
  if (convCol !== undefined) requireCol(holdings, convCol, { numeric: true, caller: "qf.stressGrid", label: "convexity" });
  if (cs01Col !== undefined) requireCol(holdings, cs01Col, { numeric: true, caller: "qf.stressGrid", label: "cs01" });
  if (sdCol !== undefined) requireCol(holdings, sdCol, { numeric: true, caller: "qf.stressGrid", label: "spreadDuration" });
  if (deltaCol !== undefined) requireCol(holdings, deltaCol, { numeric: true, caller: "qf.stressGrid", label: "delta" });
  if (gammaCol !== undefined) requireCol(holdings, gammaCol, { numeric: true, caller: "qf.stressGrid", label: "gamma" });
  if (vegaCol !== undefined) requireCol(holdings, vegaCol, { numeric: true, caller: "qf.stressGrid", label: "vega" });
  if (fxExpCol !== undefined) requireCol(holdings, fxExpCol, { numeric: true, caller: "qf.stressGrid", label: "fxExposure" });

  if (rateShockCol !== undefined) requireCol(scenarios, rateShockCol, { numeric: true, caller: "qf.stressGrid", label: "rateShockBps" });
  if (spreadShockCol !== undefined) requireCol(scenarios, spreadShockCol, { numeric: true, caller: "qf.stressGrid", label: "spreadShockBps" });
  if (eqShockCol !== undefined) requireCol(scenarios, eqShockCol, { numeric: true, caller: "qf.stressGrid", label: "equityShockPct" });
  if (volShockCol !== undefined) requireCol(scenarios, volShockCol, { numeric: true, caller: "qf.stressGrid", label: "volShockPts" });
  if (fxShockCol !== undefined) requireCol(scenarios, fxShockCol, { numeric: true, caller: "qf.stressGrid", label: "fxShockPct" });

  const sRate = "__qf_sg_rate";
  const sSpread = "__qf_sg_spread";
  const sEq = "__qf_sg_eq";
  const sVol = "__qf_sg_vol";
  const sFx = "__qf_sg_fx";

  const ratePnlCol = ident(`${prefix}rate_pnl`);
  const creditPnlCol = ident(`${prefix}credit_pnl`);
  const equityPnlCol = ident(`${prefix}equity_pnl`);
  const volPnlCol = ident(`${prefix}vol_pnl`);
  const fxPnlCol = ident(`${prefix}fx_pnl`);
  const totalPnlCol = ident(`${prefix}total_pnl`);

  const hasShockCols =
    rateShockCol !== undefined ||
    spreadShockCol !== undefined ||
    eqShockCol !== undefined ||
    volShockCol !== undefined ||
    fxShockCol !== undefined;

  const rightFrame = hasShockCols
    ? scenarios.untyped().assign((r) => {
        const extra: Record<string, C.RowValue> = {};
        if (rateShockCol !== undefined) extra[sRate] = r[rateShockCol]!.cast(t.Float64).nanToNull().fillNull(0);
        if (spreadShockCol !== undefined) extra[sSpread] = r[spreadShockCol]!.cast(t.Float64).nanToNull().fillNull(0);
        if (eqShockCol !== undefined) extra[sEq] = r[eqShockCol]!.cast(t.Float64).nanToNull().fillNull(0);
        if (volShockCol !== undefined) extra[sVol] = r[volShockCol]!.cast(t.Float64).nanToNull().fillNull(0);
        if (fxShockCol !== undefined) extra[sFx] = r[fxShockCol]!.cast(t.Float64).nanToNull().fillNull(0);
        return extra;
      })
    : scenarios.untyped();

  const zero = (): QfFloatExpr => lit(0, t.Float64) as unknown as QfFloatExpr;
  const cleanNum = (r: Readonly<Record<string, any>>, col: string): QfFloatExpr =>
    r[col]!.cast(t.Float64).nanToNull().fillNull(0) as unknown as QfFloatExpr;

  const dropScratch: string[] = [];
  if (rateShockCol !== undefined) dropScratch.push(sRate);
  if (spreadShockCol !== undefined) dropScratch.push(sSpread);
  if (eqShockCol !== undefined) dropScratch.push(sEq);
  if (volShockCol !== undefined) dropScratch.push(sVol);
  if (fxShockCol !== undefined) dropScratch.push(sFx);

  let grid = holdings
    .untyped()
    .crossJoin(rightFrame, { suffix })
    .assign((r) => {
      const mv = mvCol !== undefined ? cleanNum(r, mvCol) : zero();

      // 1. Rates P&L: -dv01 * dBps + 0.5 * convexity * MV * (dBps / 10000)^2
      let ratePnl = zero();
      if (rateShockCol !== undefined && (dv01Col !== undefined || convCol !== undefined)) {
        const dBps = r[sRate]!.cast(t.Float64) as unknown as QfFloatExpr;
        const lin = dv01Col !== undefined ? (cleanNum(r, dv01Col).mul(dBps).neg() as unknown as QfFloatExpr) : zero();
        if (convCol !== undefined) {
          const dy = dBps.div(10_000) as unknown as QfFloatExpr;
          const quad = cleanNum(r, convCol).mul(mv).mul(dy).mul(dy).mul(0.5) as unknown as QfFloatExpr;
          ratePnl = dv01Col !== undefined ? (lin.add(quad) as unknown as QfFloatExpr) : quad;
        } else {
          ratePnl = lin;
        }
      }

      // 2. Credit P&L: -cs01 * dSpreadBps OR -spreadDuration * MV * (dSpreadBps / 10000)
      let creditPnl = zero();
      if (spreadShockCol !== undefined) {
        const dSpd = r[sSpread]!.cast(t.Float64) as unknown as QfFloatExpr;
        if (cs01Col !== undefined) {
          creditPnl = cleanNum(r, cs01Col).mul(dSpd).neg() as unknown as QfFloatExpr;
        } else if (sdCol !== undefined) {
          creditPnl = cleanNum(r, sdCol).mul(mv).mul(dSpd.div(10_000)).neg() as unknown as QfFloatExpr;
        }
      }

      // 3. Equity P&L: delta * MV * eqShock + 0.5 * gamma * MV * eqShock^2
      let equityPnl = zero();
      if (eqShockCol !== undefined && (deltaCol !== undefined || gammaCol !== undefined)) {
        const eq = r[sEq]!.cast(t.Float64) as unknown as QfFloatExpr;
        const lin = deltaCol !== undefined ? (cleanNum(r, deltaCol).mul(mv).mul(eq) as unknown as QfFloatExpr) : zero();
        if (gammaCol !== undefined) {
          const quad = cleanNum(r, gammaCol).mul(mv).mul(eq).mul(eq).mul(0.5) as unknown as QfFloatExpr;
          equityPnl = deltaCol !== undefined ? (lin.add(quad) as unknown as QfFloatExpr) : quad;
        } else {
          equityPnl = lin;
        }
      }

      // 4. Volatility P&L: vega * volShockPts
      const volPnl =
        volShockCol !== undefined && vegaCol !== undefined
          ? (cleanNum(r, vegaCol).mul(r[sVol]!.cast(t.Float64)) as unknown as QfFloatExpr)
          : zero();

      // 5. FX P&L: fxExposure * fxShockPct
      const fxPnl =
        fxShockCol !== undefined && fxExpCol !== undefined
          ? (cleanNum(r, fxExpCol).mul(r[sFx]!.cast(t.Float64)) as unknown as QfFloatExpr)
          : zero();

      return {
        [ratePnlCol]: ratePnl,
        [creditPnlCol]: creditPnl,
        [equityPnlCol]: equityPnl,
        [volPnlCol]: volPnl,
        [fxPnlCol]: fxPnl,
      };
    })
    .assign((r) => ({
      [totalPnlCol]: r[ratePnlCol]!
        .cast(t.Float64)
        .add(r[creditPnlCol]!.cast(t.Float64))
        .add(r[equityPnlCol]!.cast(t.Float64))
        .add(r[volPnlCol]!.cast(t.Float64))
        .add(r[fxPnlCol]!.cast(t.Float64)),
    }));

  if (dropScratch.length > 0) {
    grid = grid.drop(...dropScratch);
  }

  if (groupByList.length > 0) {
    const grpLabel = opts.by !== undefined ? "by" : "groupBy";
    for (const c of groupByList) requireCol(grid, c, { caller: "qf.stressGrid", label: grpLabel });
    grid = grid.groupBy(groupByList).agg((r) => ({
      [ratePnlCol]: r[ratePnlCol]!.cast(t.Float64).sum(),
      [creditPnlCol]: r[creditPnlCol]!.cast(t.Float64).sum(),
      [equityPnlCol]: r[equityPnlCol]!.cast(t.Float64).sum(),
      [volPnlCol]: r[volPnlCol]!.cast(t.Float64).sum(),
      [fxPnlCol]: r[fxPnlCol]!.cast(t.Float64).sum(),
      [totalPnlCol]: r[totalPnlCol]!.cast(t.Float64).sum(),
    }));
  }

  return withOptionalRoles(grid, {
    measures: Object.freeze([
      Object.freeze([ratePnlCol, additiveRole()] as const),
      Object.freeze([creditPnlCol, additiveRole()] as const),
      Object.freeze([equityPnlCol, additiveRole()] as const),
      Object.freeze([volPnlCol, additiveRole()] as const),
      Object.freeze([fxPnlCol, additiveRole()] as const),
      Object.freeze([totalPnlCol, additiveRole()] as const),
    ]),
  }).typed<StressGridSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, GroupBy, Prefix, RS>>();
}

export interface StressGridFn {
  <
    L extends FrameLike,
    R extends MatchingFrame<L>,
    const GroupBy extends string | undefined = undefined,
    const Prefix extends string = "",
    const RS extends string = "_scenario",
  >(
    holdings: L,
    scenarios: R,
    opts?: StressGridOptions<GroupBy, Prefix, RS>,
  ): SameFrame<L, StressGridSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, GroupBy, Prefix, RS>>;
  <
    R extends FrameLike,
    const GroupBy extends string | undefined = undefined,
    const Prefix extends string = "",
    const RS extends string = "_scenario",
  >(
    scenarios: R,
    opts?: StressGridOptions<GroupBy, Prefix, RS>,
  ): R extends { readonly sql: unknown }
    ? <S extends Schema>(holdings: Frame<S>) => Frame<StressGridSchema<S, SchemaOfFrame<R>, GroupBy, Prefix, RS>>
    : <S extends Schema>(holdings: LocalFrame<S>) => LocalFrame<StressGridSchema<S, SchemaOfFrame<R>, GroupBy, Prefix, RS>>;
}

/**
 * Declarative multi-asset scenario stress harness (`spec/financial-packs.md §3.3`, decision 0132):
 * cross-joins a `holdings` frame against a `scenarios` frame in one ClickHouse pass and computes per-holding
 * (or `by`-aggregated, deprecated alias `groupBy`) Taylor P&L decomposition.
 * Supports both direct `qf.stressGrid(holdings, scenarios, opts?)` and curried `holdings.pipe(qf.stressGrid(scenarios, opts?))` (decision 0190).
 * - `<prefix>rate_pnl = -dv01 * rateShockBps + 0.5 * convexity * marketValue * (rateShockBps / 10000)^2`
 * - `<prefix>credit_pnl = -cs01 * spreadShockBps` (or `-spreadDuration * marketValue * (spreadShockBps / 10000)`)
 * - `<prefix>equity_pnl = delta * marketValue * equityShockPct + 0.5 * gamma * marketValue * equityShockPct^2`
 * - `<prefix>vol_pnl = vega * volShockPts`
 * - `<prefix>fx_pnl = fxExposure * fxShockPct`
 * - `<prefix>total_pnl = rate_pnl + credit_pnl + equity_pnl + vol_pnl + fx_pnl`.
 */
export const stressGrid: StressGridFn = /* @__PURE__ */ takes(
  "qf.stressGrid",
  "3 scenario marketValue notional dv01 convexity cs01 spreadDuration delta gamma vega fxExposure rateShockBps spreadShockBps equityShockPct volShockPts fxShockPct by groupBy prefix suffix",
  ((...args: unknown[]): unknown => {
    if (args.length === 0) {
      requireFrame(undefined, "qf.stressGrid", "holdings");
    }
    if (args.length === 1) {
      requireFrame(args[0], "qf.stressGrid", "scenarios");
      return (holdings: AnyFrame) => buildStressGrid(holdings, args[0] as AnyFrame, {});
    }
    if (args.length === 2) {
      if (isFrameLike(args[1])) {
        return buildStressGrid(args[0] as AnyFrame, args[1], {});
      }
      if (args[1] === undefined || isPlainRecord(args[1])) {
        requireFrame(args[0], "qf.stressGrid", "scenarios");
        const opts = given(args[1], "qf.stressGrid", ...STRESS_GRID_KEYS) as StressGridOptions;
        parseStressGridOptions(opts);
        return (holdings: AnyFrame) => buildStressGrid(holdings, args[0] as AnyFrame, opts);
      }
      requireFrame(args[1], "qf.stressGrid", "scenarios");
    }
    return buildStressGrid(args[0] as AnyFrame, args[1] as AnyFrame, (args[2] ?? {}) as StressGridOptions);
  }) as (...args: never[]) => unknown,
) as unknown as StressGridFn;
