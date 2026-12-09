// Quantitative finance pack (`@chdf/chdf/packs/qf`, §3.2, §5.6; #49, decisions 0113, 0115, 0124).
//
// Pure functions expanding eagerly to core chdf Expr, Agg, and Frame nodes:
// - Symbolic differentiation (`diff`, `grad`) over core numeric Expr ASTs with constant folding
// - Black-Scholes-Merton normal PDF/CDF, European option pricing, and analytical Greeks (`normPdf`, `normCdf`, `bsPrice`, `bsGreeks`)
// - Linear-AST Newton-Raphson root solver & implied volatility with structured diagnostics (`solveRoot`, `impliedVol`)
// - Causal microstructure, volatility surface/regime, sizing, and portfolio transforms (`executionVsMid`, `drawdown`, `realizedVol`, `sharpe`, ...)
// - Fixed income & yield curve (`bondPrice`, `bondMetrics`, `bondYtm`, `forwardRate`, `curveButterfly`, `carryRolldown`)
// - Credit risk (`creditTriangle`, `cdsBasis`, `dts`, `zSpread`, `mertonCredit`)
// - Portfolio & risk parity (`volTargetWeights`, `rollingBeta`, `sortino`, `calmar`, `informationRatio`)
//
// Zero runtime dependencies, zero prototype patching, zero custom IR nodes.
//
// Citations:
// - Volatility surface, term-structure, event-variance, regime, and sizing notes: https://moontowermeta.com/
// - Merton (1974), Ben Dor et al. (2007), CME Group Treasury/DV01 & Bridgewater All Weather: see `spec/financial-packs.md`.

import type {
  Agg,
  AnyFrame,
  ColType,
  DynamicSchema,
  Expr,
  ExprNode,
  FixedDurationInput,
  Frame,
  FrameFn,
  NumericKey,
  OrderSpec,
  RowOf,
  Schema,
  TArray,
  TBool,
  TDecimal,
  TFloat,
  TInt,
  TemporalKey,
  TypeSpecs,
  TypeText,
  Typed,
  ValidType,
} from "../../spec/contracts.ts";
import type * as C from "../../spec/contracts.ts";
import { allowedCalls, fnName, ident } from "../classify.ts";
import { fail } from "../errors.ts";
import { Ex, ascSpec, isDeferred, literal, typeSpec, when as whenImpl } from "../expr.ts";
import { loadExpr } from "../load.ts";
import { given, takes } from "../takes.ts";
import { t as tImpl } from "../types.ts";
import { checkNumericExpr, isDecimalCol, requireCol, requireColOrConst } from "./_cols.ts";
import type {
  PackAsofSchema,
  PackAssign,
  PackFloatExpr,
  PackFloatFields,
  PackNumExpr,
  PackNumInput,
  PackSingleFloat,
  PackSolverSchema,
  PackStrExpr,
  SchemaOfFrame,
} from "./_types.ts";

const t = tImpl as unknown as TypeSpecs;
const lit = literal as unknown as typeof C.lit;
const when = whenImpl as unknown as typeof C.when;
const asc = ascSpec as unknown as typeof C.asc;
const exprOf = (value: Typed<"row", ValidType, boolean>): ExprNode => {
  if (!(value instanceof Ex) || isDeferred(value)) fail("E-TYPE", "Expected a bound row expression.");
  return value.node as unknown as ExprNode;
};
const rowFloat = (node: ExprNode): QfFloatExpr => {
  const loaded = loadExpr(node);
  const markCalls = (n: unknown): void => {
    if (!n || typeof n !== "object") return;
    const obj = n as Record<string, unknown>;
    if (obj["kind"] === "call") allowedCalls.add(obj);
    for (const v of Object.values(obj)) {
      if (Array.isArray(v)) {
        for (const item of v) markCalls(item);
      } else if (v && typeof v === "object") {
        markCalls(v);
      }
    }
  };
  markCalls(loaded);
  return new Ex(loaded, "row", typeSpec(t.Float64, "qf.diff").rt) as unknown as QfFloatExpr;
};

export type QfNumExpr = PackNumExpr;
export type QfNumInput = PackNumInput;
export type QfFloatExpr = PackFloatExpr;

export type WithBsGreeksSchema<S extends Schema, Prefix extends string = ""> = PackFloatFields<
  S,
  Prefix,
  "price" | "delta" | "gamma" | "vega" | "theta" | "rho" | "vanna" | "volga" | "charm" | "speed"
>;

export type SolveRootSchema<S extends Schema, As extends string = ""> =
  string extends As
    ? DynamicSchema
    : As extends ""
      ? PackAssign<
          S,
          {
            readonly value: ColType<TFloat, true>;
            readonly residual: ColType<TFloat, true>;
            readonly converged: ColType<TBool, false>;
          }
        >
      : PackSolverSchema<S, As>;

export type ImpliedVolSchema<S extends Schema, As extends string = "iv"> = PackSolverSchema<S, As>;
export type BondYtmSchema<S extends Schema, As extends string = "ytm"> = PackSolverSchema<S, As>;
export type ZSpreadSchema<S extends Schema, As extends string = "z_spread"> = PackSolverSchema<S, As>;

type ExecPriceDType<
  L extends Schema,
  R extends Schema,
  P extends string,
  B extends string,
  A extends string,
> = P extends keyof L
  ? B extends keyof R
    ? A extends keyof R
      ? (L[P]["dtype"] | R[B]["dtype"] | R[A]["dtype"]) extends infer U
        ? TFloat extends U
          ? TFloat
          : TDecimal extends U
            ? TDecimal
            : TFloat
        : TFloat
      : TFloat
    : TFloat
  : TFloat;

export type ExecutionVsMidSchema<
  L extends Schema,
  R extends Schema,
  On extends string = "sym",
  RS extends string = "_right",
  P extends string = "px",
  B extends string = "bid",
  A extends string = "ask",
> = PackAsofSchema<L, R, On, "left", RS> extends infer Base extends Schema
  ? PackAssign<
      Base,
      {
        readonly mid: ColType<ExecPriceDType<L, R, P, B, A>, true>;
        readonly spread: ColType<ExecPriceDType<L, R, P, B, A>, true>;
        readonly slippage: ColType<ExecPriceDType<L, R, P, B, A>, true>;
        readonly slippage_bps: ColType<TFloat, true>;
      }
    >
  : DynamicSchema;

export type DrawdownSchema<S extends Schema, K extends NumericKey<S>, Prefix extends string = ""> =
  string extends Prefix
    ? DynamicSchema
    : PackAssign<
        S,
        {
          readonly [P in `${Prefix}peak` | `${Prefix}drawdown` | `${Prefix}drawdown_pct`]: P extends `${Prefix}drawdown_pct`
            ? ColType<TFloat, true>
            : ColType<K extends keyof S ? (S[K]["dtype"] extends TDecimal ? TDecimal : TFloat) : TFloat, true>;
        }
      >;

export type RealizedVolSchema<S extends Schema, As extends string = "realized_vol"> = PackSingleFloat<S, As>;

export type VolRegimeSchema<S extends Schema, Prefix extends string = ""> = PackFloatFields<
  S,
  Prefix,
  "rv_daily" | "rv_slow" | "trend_ratio" | "variance_ratio" | "vcr"
>;

export type ParkinsonVolSchema<S extends Schema, As extends string = "parkinson_vol"> = PackSingleFloat<S, As>;

export type VolTargetWeightsSchema<
  S extends Schema,
  Prefix extends string = "",
  TargetVol extends number | undefined = undefined,
> = PackFloatFields<
  S,
  Prefix,
  | "vol"
  | "raw_weight"
  | "weight"
  | ([TargetVol] extends [number] ? "port_vol" | "leverage" | "scaled_weight" : never)
>;

export type RollingBetaSchema<S extends Schema, Prefix extends string = ""> = PackFloatFields<
  S,
  Prefix,
  "beta" | "alpha" | "residual"
>;

export interface BsOptions {
  readonly spot: QfNumInput;
  readonly strike: QfNumInput;
  readonly rate: QfNumInput;
  readonly vol: QfNumInput;
  readonly time: QfNumInput;
  readonly kind?: "call" | "put" | PackStrExpr;
  readonly dividend?: QfNumInput;
}

export interface BsGreeksOptions extends BsOptions {
  /**
   * Greek scaling convention:
   * - `"math"` (default): raw continuous partial derivatives (`dP/dvol`, `dP/dT` per year, `dP/dr`).
   * - `"desk"`: trading-desk units (`vega` per +1% vol `* 0.01`, `theta` per calendar day `/ 365`,
   *   `rho` per +1% rate `* 0.01`, `vanna` per +1% vol `* 0.01`, `volga` per 1% vol^2 `* 0.0001`,
   *   `charm` per calendar day `/ 365`).
   */
  readonly convention?: "math" | "desk";
}

export interface BsGreeks {
  readonly price: QfFloatExpr;
  readonly delta: QfFloatExpr;
  readonly gamma: QfFloatExpr;
  readonly vega: QfFloatExpr;
  readonly theta: QfFloatExpr;
  readonly rho: QfFloatExpr;
  /** Cross sensitivity `d(delta)/d(vol) = d(vega)/d(spot)` (spot-vol correlation sensitivity). */
  readonly vanna: QfFloatExpr;
  /** Volatility convexity `d^2(price)/d(vol)^2 = d(vega)/d(vol)` (a.k.a. vomma). */
  readonly volga: QfFloatExpr;
  /** Delta decay `-d(delta)/d(time)`. */
  readonly charm: QfFloatExpr;
  /** Gamma sensitivity `d(gamma)/d(spot)`. */
  readonly speed: QfFloatExpr;
}

export interface WithBsGreeksOptions<Prefix extends string = string> {
  /** Column name or constant for underlying spot price. */
  readonly spot: string | number;
  /** Column name or constant for option strike price. */
  readonly strike: string | number;
  /** Column name or constant for risk-free rate (annualized continuous). */
  readonly rate: string | number;
  /** Column name or constant for option volatility (annualized). */
  readonly vol: string | number;
  /** Column name or constant for time to maturity in years. */
  readonly time: string | number;
  /** `"call"`, `"put"`, or column name holding `"call"` / `"put"` (default `"call"`). */
  readonly kind?: "call" | "put" | string;
  /** Optional column name or constant for continuous dividend yield (default `0`). */
  readonly dividend?: string | number;
  /**
   * Greek scaling convention: `"math"` (default, raw partial derivatives) or `"desk"`
   * (`vega`/`rho`/`vanna` per +1%, `volga` per 1%^2, `theta`/`charm` per calendar day `/ 365`).
   */
  readonly convention?: "math" | "desk";
  /** Optional output column prefix (default `""`), emitting `<prefix>price`, `<prefix>delta`, `<prefix>gamma`, `<prefix>vega`, `<prefix>theta`, `<prefix>rho`, `<prefix>vanna`, `<prefix>volga`, `<prefix>charm`, `<prefix>speed`. */
  readonly prefix?: Prefix;
}

export interface SolveRootOptions<S extends Schema = DynamicSchema, As extends string = string> {
  /** Output column base name (default `"value"`, producing `"value"`, `"residual"`, `"converged"`; when set to e.g. `"iv"`, produces `"iv"`, `"iv_residual"`, `"iv_converged"`). */
  readonly as?: As;
  /** Objective function `f(r, x)` whose root `f(r, x) = target` is solved per row. */
  readonly f: (r: RowOf<S>, x: QfFloatExpr) => QfNumInput;
  /** Optional analytical derivative `df/dx`. When omitted, `f(r, x)` is differentiated symbolically via `diff()`. */
  readonly df?: (r: RowOf<S>, x: QfFloatExpr) => QfNumInput;
  /** Initial guess (constant or row expression callback). */
  readonly initial: QfNumInput | ((r: RowOf<S>) => QfNumInput);
  /** Target value for `f(r, x) = target` (default `0`). */
  readonly target?: QfNumInput | ((r: RowOf<S>) => QfNumInput);
  /** Number of safeguarded Newton-Raphson iterations (`1..16`, default `8`). AST size is strictly O(iterations). */
  readonly iterations?: number;
  /** Absolute residual tolerance `|f(x) - target| <= tolerance` for `converged` (default `1e-8`). */
  readonly tolerance?: number;
  /** Optional lower clamp bound for iterates. */
  readonly min?: QfNumInput;
  /** Optional upper clamp bound for iterates. */
  readonly max?: QfNumInput;
  /** When `true`, emit `NULL` in `<as>` for non-converged rows while preserving `<as>_residual` and `<as>_converged = false` (default `false`). */
  readonly nullOnNonConverged?: boolean;
}

export interface ImpliedVolOptions<As extends string = string> {
  /** Column name or constant for observed option market price. */
  readonly price: string | number;
  /** Column name or constant for underlying spot price. */
  readonly spot: string | number;
  /** Column name or constant for option strike price. */
  readonly strike: string | number;
  /** Column name or constant for risk-free rate (annualized continuous). */
  readonly rate: string | number;
  /** Column name or constant for time to maturity in years. */
  readonly time: string | number;
  /** `"call"`, `"put"`, or column name holding `"call"` / `"put"` (default `"call"`). */
  readonly kind?: "call" | "put" | string;
  /** Optional column name or constant for continuous dividend yield (default `0`). */
  readonly dividend?: string | number;
  /** Output column base name (default `"iv"`, emitting `"iv"`, `"iv_residual"`, `"iv_converged"`). */
  readonly as?: As;
  /** Initial volatility guess (default `0.25`). */
  readonly initial?: number;
  /** Lower clamp bound for volatility (default `1e-4`). */
  readonly min?: number;
  /** Upper clamp bound for volatility (default `5.0`). */
  readonly max?: number;
  /** Newton-Raphson iterations (`1..16`, default `10`). */
  readonly iterations?: number;
  /** Absolute price residual tolerance (default `1e-8`). */
  readonly tolerance?: number;
  /** When `true` (default), emit `NULL` in `<as>` for non-converged rows so clamped boundaries never poison downstream aggregates. */
  readonly nullOnNonConverged?: boolean;
}

export interface ExecutionVsMidOptions<
  On extends string = string,
  RS extends string = string,
  P extends string = string,
  B extends string = string,
  A extends string = string,
> {
  readonly on?: On | readonly On[];
  readonly time?: string | readonly [string, string];
  readonly side?: string;
  readonly price?: P;
  readonly bid?: B;
  readonly ask?: A;
  readonly tolerance?: FixedDurationInput;
  readonly tieBreak?: "unique" | string | readonly string[];
  readonly suffix?: RS;
}

export interface DrawdownOptions<
  S extends Schema = DynamicSchema,
  K extends NumericKey<S> = NumericKey<S>,
  Prefix extends string = string,
> {
  readonly value: K;
  readonly on?: TemporalKey<S>;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly prefix?: Prefix;
}

export interface RealizedVolOptions<
  S extends Schema = DynamicSchema,
  K extends NumericKey<S> = NumericKey<S>,
  As extends string = string,
> {
  readonly price: K;
  readonly on?: TemporalKey<S>;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly window?: FixedDurationInput;
  readonly rows?: number;
  readonly minPeriods?: number;
  readonly annualize?: number;
  readonly ddof?: 0 | 1;
  readonly method?: "log" | "simple";
  /** Use zero-mean quadratic variation `sqrt(annualize * mean(r^2))` (vol-trading convention including drift; default `false`). */
  readonly zeroMean?: boolean;
  readonly as?: As;
}

export interface SharpeOptions {
  readonly returns: QfNumInput;
  readonly riskFree?: number;
  readonly annualize?: number;
  readonly ddof?: 0 | 1;
}

export interface ForwardVolOptions {
  readonly nearVol: QfNumInput;
  readonly farVol: QfNumInput;
  readonly nearTime: QfNumInput;
  readonly farTime: QfNumInput;
}

export interface EventVolOptions {
  /** Annualized term volatility spanning regular days + event day(s). */
  readonly termVol: QfNumInput;
  /** Annualized non-event ("clean" / "base") daily volatility. */
  readonly baseVol: QfNumInput;
  /** Total business/trading days in the term. */
  readonly termDays: QfNumInput;
  /** Number of event days inside the term (default `1`). */
  readonly eventDays?: QfNumInput;
  /** Trading days per year for converting annualized event vol to daily move (default `252`). */
  readonly annualize?: number;
}

export interface EventVolResult {
  readonly eventVol: QfFloatExpr;
  readonly eventMoveStd: QfFloatExpr;
  readonly eventStraddlePct: QfFloatExpr;
  readonly eventVarShare: QfFloatExpr;
}

export interface CleanVolOptions {
  /** Annualized dirty term volatility containing the event. */
  readonly termVol: QfNumInput;
  /** Implied or assumed event move as a decimal fraction of spot (default: straddle/MAD move, e.g. `0.065` for 6.5%). */
  readonly eventMovePct: QfNumInput;
  /** Total business/trading days in the term. */
  readonly termDays: QfNumInput;
  /** Number of event days removed (default `1`). */
  readonly eventDays?: QfNumInput;
  /** Trading days per year (default `252`). */
  readonly annualize?: number;
  /** If `true`, `eventMovePct` is already a 1-SD move instead of a straddle/MAD move (default `false`). */
  readonly moveIsStd?: boolean;
}

export interface WeightedVegaOptions {
  readonly vega: QfNumInput;
  /** Option time to expiry in years (or same unit as `fulcrumDays / annualize`). */
  readonly time: QfNumInput;
  /** Fulcrum tenor in days (default `30` days). */
  readonly fulcrumDays?: number;
  /** Days per year matching `time` (default `365`). */
  readonly annualize?: number;
}

export interface StraddleApproxOptions {
  readonly spot: QfNumInput;
  readonly vol: QfNumInput;
  readonly time: QfNumInput;
}

export interface ImpliedDailyMoveOptions {
  readonly vol: QfNumInput;
  readonly annualize?: number;
}

export interface ImpliedDailyMoveResult {
  readonly dailyStd: QfFloatExpr;
  readonly dailyStraddlePct: QfFloatExpr;
}

export interface NormalizedSkewOptions {
  readonly wingVol: QfNumInput;
  readonly atmVol: QfNumInput;
  readonly spot?: QfNumInput;
  readonly strike?: QfNumInput;
  readonly time?: QfNumInput;
}

export interface NormalizedSkewResult {
  readonly normalizedSkew: QfFloatExpr;
  readonly volSpread: QfFloatExpr;
  readonly stdMoneyness?: QfFloatExpr;
}

export interface VrpOptions {
  readonly impliedVol: QfNumInput;
  readonly realizedVol: QfNumInput;
}

export interface VrpResult {
  readonly volSpread: QfFloatExpr;
  readonly volRatio: QfFloatExpr;
  readonly varSpread: QfFloatExpr;
}

export interface OptionPnlDecompOptions {
  readonly spot: QfNumInput;
  readonly dSpot: QfNumInput;
  readonly vol: QfNumInput;
  readonly dVol: QfNumInput;
  /** Elapsed time fraction in years (e.g. `1 / 252` for one trading day). */
  readonly dt: QfNumInput;
  readonly delta: QfNumInput;
  readonly gamma: QfNumInput;
  readonly vega: QfNumInput;
  readonly theta: QfNumInput;
  readonly vanna?: QfNumInput;
  readonly volga?: QfNumInput;
  readonly actualPnl?: QfNumInput;
  readonly contracts?: QfNumInput;
  readonly multiplier?: QfNumInput;
}

export interface OptionPnlDecompResult {
  readonly deltaPnl: QfFloatExpr;
  readonly gammaPnl: QfFloatExpr;
  readonly thetaPnl: QfFloatExpr;
  readonly vegaPnl: QfFloatExpr;
  readonly realizedVolPnl: QfFloatExpr;
  readonly variancePnl: QfFloatExpr;
  readonly volPnl: QfFloatExpr;
  readonly vannaPnl?: QfFloatExpr;
  readonly volgaPnl?: QfFloatExpr;
  readonly totalPnl: QfFloatExpr;
  readonly unexplainedPnl?: QfFloatExpr;
}

export interface VolRegimeOptions<
  S extends Schema = DynamicSchema,
  K extends NumericKey<S> = NumericKey<S>,
  Prefix extends string = string,
> {
  readonly price: K;
  readonly on?: TemporalKey<S>;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  /** Trailing lookback window in bars (default `20`). */
  readonly rows?: number;
  /** Slow sampling stride in bars for Trend Ratio / Variance Ratio (default `5`, weekly vs. daily). */
  readonly step?: number;
  readonly minPeriods?: number;
  readonly annualize?: number;
  readonly prefix?: Prefix;
}

export interface ParkinsonVolOptions<
  S extends Schema = DynamicSchema,
  H extends NumericKey<S> = NumericKey<S>,
  L extends NumericKey<S> = NumericKey<S>,
  As extends string = string,
> {
  readonly high: H;
  readonly low: L;
  readonly on?: TemporalKey<S>;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly window?: FixedDurationInput;
  readonly rows?: number;
  readonly minPeriods?: number;
  readonly annualize?: number;
  readonly as?: As;
}

export interface VolDragOptions {
  readonly meanReturn: QfNumInput;
  readonly vol: QfNumInput;
}

export interface VolDragResult {
  readonly drag: QfFloatExpr;
  readonly geometricReturn: QfFloatExpr;
}

export interface KellyOptions {
  readonly expectedReturn: QfNumInput;
  readonly vol: QfNumInput;
  readonly riskFree?: QfNumInput;
  /** Kelly multiplier (e.g. `0.5` for half-Kelly, default `1`). */
  readonly fraction?: QfNumInput;
  /** Optional symmetric leverage cap `[-maxLeverage, +maxLeverage]`. */
  readonly maxLeverage?: QfNumInput;
}

export interface KellyResult {
  readonly fullKelly: QfFloatExpr;
  readonly fraction: QfFloatExpr;
  readonly expectedGrowth: QfFloatExpr;
}

export interface BondPriceOptions {
  /** Annual coupon rate as a decimal (e.g. `0.05` for 5%). */
  readonly couponRate: QfNumInput;
  /** Yield to maturity as a decimal (e.g. `0.04` for 4%). */
  readonly yield: QfNumInput;
  /** Time to maturity in years (`T > 0`; total periods `N = frequency * maturity`). */
  readonly maturity: QfNumInput;
  /** Face / par value (default `100`). */
  readonly face?: QfNumInput;
  /** Coupon payments per year (default `2` for semiannual). */
  readonly frequency?: QfNumInput;
}

export interface BondMetrics {
  readonly price: QfFloatExpr;
  readonly macaulayDuration: QfFloatExpr;
  readonly modifiedDuration: QfFloatExpr;
  readonly dv01: QfFloatExpr;
  readonly convexity: QfFloatExpr;
}

export interface BondYtmOptions<As extends string = string> {
  /** Column name or constant for observed bond clean price. */
  readonly price: string | number;
  /** Column name or constant for annual coupon rate (decimal). */
  readonly couponRate: string | number;
  /** Column name or constant for time to maturity in years. */
  readonly maturity: string | number;
  /** Column name or constant for face / par value (default `100`). */
  readonly face?: string | number;
  /** Column name or constant for coupon frequency per year (default `2`). */
  readonly frequency?: string | number;
  /** Output column base name (default `"ytm"`, emitting `"ytm"`, `"ytm_residual"`, `"ytm_converged"`). */
  readonly as?: As;
  /** Optional fixed initial yield guess (when omitted, uses current-yield + pull-to-par approximation). */
  readonly initial?: number;
  /** Lower clamp bound for yield (default `-0.99`). */
  readonly min?: number;
  /** Upper clamp bound for yield (default `5.0`). */
  readonly max?: number;
  /** Newton-Raphson iterations (`1..16`, default `8`). */
  readonly iterations?: number;
  /** Absolute price residual tolerance (default `1e-8`). */
  readonly tolerance?: number;
  /** When `true` (default), emit `NULL` in `<as>` for non-converged rows so clamped boundaries never poison downstream aggregates. */
  readonly nullOnNonConverged?: boolean;
}

export interface ForwardRateOptions {
  readonly nearRate: QfNumInput;
  readonly farRate: QfNumInput;
  readonly nearTime: QfNumInput;
  readonly farTime: QfNumInput;
  /**
   * Compounding convention:
   * - `"continuous"` (default) or `"linear"` (alias): `(farRate * farTime - nearRate * nearTime) / (farTime - nearTime)`
   * - `"annual"` or `"compound"` (alias): `((1 + farRate)^farTime / (1 + nearRate)^nearTime)^(1 / (farTime - nearTime)) - 1`.
   */
  readonly compounding?: "continuous" | "linear" | "annual" | "compound";
}

export interface CurveButterflyOptions {
  readonly short: QfNumInput;
  readonly belly: QfNumInput;
  readonly long: QfNumInput;
  /** Weight on the short wing (default `1`). */
  readonly shortWeight?: QfNumInput;
  /** Weight on the long wing (default `1`). */
  readonly longWeight?: QfNumInput;
  /**
   * Butterfly sign convention:
   * - `"belly"` (default, rates-desk 2s5s10s convention): `(shortWeight + longWeight) * belly - (shortWeight * short + longWeight * long)` (`2 * belly - (short + long)` for equal weights).
   * - `"wings"` (futures-curve convention): `(shortWeight * short + longWeight * long) - (shortWeight + longWeight) * belly` (`short - 2 * belly + long` for equal weights).
   */
  readonly convention?: "belly" | "wings";
}

export interface CurveButterflyResult {
  readonly slope: QfFloatExpr;
  readonly butterfly: QfFloatExpr;
}

export interface CarryRolldownOptions {
  readonly yield: QfNumInput;
  readonly financingRate: QfNumInput;
  readonly modifiedDuration: QfNumInput;
  readonly rolledYield: QfNumInput;
  /** Holding horizon in years (e.g. `0.25` for 3M, `1` for 1Y). */
  readonly dt: QfNumInput;
}

export interface CarryRolldownResult {
  readonly carry: QfFloatExpr;
  readonly rolldown: QfFloatExpr;
  readonly total: QfFloatExpr;
}

export interface CreditTriangleOptions {
  /** Credit spread as a decimal (e.g. `0.015` for 150 bps). */
  readonly spread: QfNumInput;
  /** Assumed recovery rate in `[0, 1)` (default `0.4`). */
  readonly recovery?: QfNumInput;
  /** Horizon in years `>= 0` (default `1`). */
  readonly horizon?: QfNumInput;
}

export interface CreditTriangleResult {
  readonly lgd: QfFloatExpr;
  readonly hazardRate: QfFloatExpr;
  readonly survivalProb: QfFloatExpr;
  /** Risk-neutral implied cumulative default probability `1 - exp(-hazardRate * horizon)` (canonical, matching `mertonCredit.riskNeutralPd`). */
  readonly riskNeutralPd: QfFloatExpr;
  /** Backward-compatible alias for `riskNeutralPd` (risk-neutral implied cumulative default probability). */
  readonly defaultProb: QfFloatExpr;
}

export interface CdsBasisOptions {
  readonly cdsSpread: QfNumInput;
  readonly bondSpread: QfNumInput;
}

export interface DtsOptions {
  readonly spreadDuration: QfNumInput;
  readonly spread: QfNumInput;
}

export interface ZSpreadCashFlow {
  /** Cash-flow payment time in years (column name or constant). */
  readonly time: string | number;
  /** Cash-flow amount (column name or constant). */
  readonly cashFlow: string | number;
  /** Zero rate at this tenor (column name or constant). */
  readonly zeroRate: string | number;
}

export interface ZSpreadCommonOptions<As extends string = string> {
  /** Column name or constant for observed bond market price. */
  readonly price: string | number;
  /** Output column base name (default `"z_spread"`, emitting `"z_spread"`, `"z_spread_residual"`, `"z_spread_converged"`). */
  readonly as?: As;
  /** Initial spread guess (default `0.01` for schedules, or YTM approximation minus `zeroRate` for bonds). */
  readonly initial?: number;
  /** Lower clamp bound for spread (default `-0.5`). */
  readonly min?: number;
  /** Upper clamp bound for spread (default `5.0`). */
  readonly max?: number;
  /** Newton-Raphson iterations (`1..16`, default `8`). */
  readonly iterations?: number;
  /** Absolute price residual tolerance (default `1e-8`). */
  readonly tolerance?: number;
  /** When `true` (default), emit `NULL` in `<as>` for non-converged rows so clamped boundaries never poison downstream aggregates. */
  readonly nullOnNonConverged?: boolean;
}

export interface ZSpreadBondOptions<As extends string = string> extends ZSpreadCommonOptions<As> {
  readonly couponRate: string | number;
  readonly maturity: string | number;
  readonly zeroRate: string | number;
  readonly face?: string | number;
  readonly frequency?: string | number;
  readonly cashFlows?: undefined;
}

export interface ZSpreadScheduleOptions<As extends string = string> extends ZSpreadCommonOptions<As> {
  /** Explicit fixed-tenor cash-flow schedule discounted along a zero curve. */
  readonly cashFlows: readonly ZSpreadCashFlow[];
  /** Discounting convention: `"continuous"` (default) or `"periodic"`. */
  readonly compounding?: "continuous" | "periodic";
  /** Compounding frequency per year when `compounding: "periodic"` (default `2`). */
  readonly frequency?: number;
}

export type ZSpreadOptions<As extends string = string> = ZSpreadBondOptions<As> | ZSpreadScheduleOptions<As>;

export interface MertonCreditOptions {
  /** Firm asset value `V > 0`. */
  readonly assetValue: QfNumInput;
  /** Face value of zero-coupon debt `D > 0`. */
  readonly debt: QfNumInput;
  /** Risk-free interest rate `r` (continuous annualized). */
  readonly rate: QfNumInput;
  /** Asset return volatility `sigma_V > 0`. */
  readonly assetVol: QfNumInput;
  /** Horizon / debt maturity `T > 0` in years. */
  readonly time: QfNumInput;
  /** Physical asset drift `mu` for Distance-to-Default and physical PD (defaults to `rate`). */
  readonly drift?: QfNumInput;
}

export interface MertonCreditResult {
  readonly equityValue: QfFloatExpr;
  readonly debtValue: QfFloatExpr;
  readonly d1: QfFloatExpr;
  readonly d2: QfFloatExpr;
  readonly distanceToDefault: QfFloatExpr;
  readonly riskNeutralPd: QfFloatExpr;
  readonly physicalPd: QfFloatExpr;
  readonly impliedSpread: QfFloatExpr;
}

export interface VolTargetWeightsOptions<
  S extends Schema = DynamicSchema,
  K extends NumericKey<S> = NumericKey<S>,
  Prefix extends string = string,
  TargetVol extends number | undefined = number | undefined,
> {
  /** Price column used to compute trailing realized volatility (mutually exclusive with `returns`). */
  readonly price?: K;
  /** Periodic return column used directly for trailing volatility without synthetic price indices (mutually exclusive with `price`). */
  readonly returns?: K;
  /** Asset / entity partition column(s) for trailing volatility. */
  readonly by: (keyof S & string) | readonly (keyof S & string)[];
  /** Time column for temporal windowing and cross-sectional date partitioning. */
  readonly on?: TemporalKey<S>;
  /** Order column / specification (when `on` is omitted, its leading column name partitions cross-sectional dates). */
  readonly orderBy?: OrderSpec;
  readonly window?: FixedDurationInput;
  readonly rows?: number;
  readonly minPeriods?: number;
  readonly annualize?: number;
  readonly ddof?: 0 | 1;
  readonly method?: "log" | "simple";
  readonly zeroMean?: boolean;
  /** Optional risk-budget column name (default uniform `1` per asset). */
  readonly budget?: keyof S & string;
  /** Optional annualized portfolio target volatility for diagonal-vol leverage scaling. */
  readonly targetVol?: TargetVol;
  /** Optional maximum total leverage cap when `targetVol` is set. */
  readonly maxLeverage?: number;
  /**
   * Optional non-negative integer bar lag applied to `weight` (and `leverage` / `scaled_weight` when `targetVol` is set)
   * via causal `.shift(lagWeights)` per asset (default `0`). Pass `lagWeights: 1` for end-of-bar sizing applied to next-bar returns
   * to avoid same-bar execution lookahead.
   */
  readonly lagWeights?: number;
  /** Output column name prefix (default `""`). */
  readonly prefix?: Prefix;
}

export interface RollingBetaOptions<
  S extends Schema = DynamicSchema,
  A extends NumericKey<S> = NumericKey<S>,
  F extends NumericKey<S> = NumericKey<S>,
  Prefix extends string = string,
> {
  readonly assetReturn: A;
  readonly factorReturn: F;
  readonly on?: TemporalKey<S>;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly window?: FixedDurationInput;
  readonly rows?: number;
  readonly minPeriods?: number;
  /** Output column name prefix (default `""`), emitting `<prefix>beta`, `<prefix>alpha`, `<prefix>residual`. */
  readonly prefix?: Prefix;
}

export interface SortinoOptions {
  readonly returns: QfNumInput;
  /** Per-period risk-free rate (default `0`). */
  readonly riskFree?: number;
  /** Per-period Minimum Acceptable Return (defaults to `riskFree`). */
  readonly mar?: number;
  /** Annualization factor (periods per year, default `252`). */
  readonly annualize?: number;
}

export interface CalmarOptions {
  readonly returns: QfNumInput;
  /** Drawdown percentage series (non-positive, e.g. `drawdown_pct`). */
  readonly drawdown: QfNumInput;
  /** Annualization factor (periods per year, default `252`). */
  readonly annualize?: number;
}

export interface InformationRatioOptions {
  readonly returns: QfNumInput;
  readonly benchmark: QfNumInput;
  /** Annualization factor (periods per year, default `252`). */
  readonly annualize?: number;
  readonly ddof?: 0 | 1;
}

export interface QfNamespace {
  readonly diff: typeof diff;
  readonly grad: typeof grad;
  readonly normPdf: typeof normPdf;
  readonly normCdf: typeof normCdf;
  readonly bsPrice: typeof bsPrice;
  readonly bsGreeks: typeof bsGreeks;
  readonly withBsGreeks: typeof withBsGreeks;
  readonly solveRoot: typeof solveRoot;
  readonly impliedVol: typeof impliedVol;
  readonly executionVsMid: typeof executionVsMid;
  readonly drawdown: typeof drawdown;
  readonly realizedVol: typeof realizedVol;
  readonly sharpe: typeof sharpe;
  readonly forwardVol: typeof forwardVol;
  readonly eventVol: typeof eventVol;
  readonly cleanVol: typeof cleanVol;
  readonly weightedVega: typeof weightedVega;
  readonly straddleApprox: typeof straddleApprox;
  readonly impliedDailyMove: typeof impliedDailyMove;
  readonly normalizedSkew: typeof normalizedSkew;
  readonly vrp: typeof vrp;
  readonly optionPnlDecomp: typeof optionPnlDecomp;
  readonly volRegime: typeof volRegime;
  readonly parkinsonVol: typeof parkinsonVol;
  readonly volDrag: typeof volDrag;
  readonly kellyFraction: typeof kellyFraction;
  readonly bondPrice: typeof bondPrice;
  readonly bondMetrics: typeof bondMetrics;
  readonly bondYtm: typeof bondYtm;
  readonly forwardRate: typeof forwardRate;
  readonly yieldButterfly: typeof yieldButterfly;
  readonly curveButterfly: typeof curveButterfly;
  readonly carryRolldown: typeof carryRolldown;
  readonly creditTriangle: typeof creditTriangle;
  readonly cdsBasis: typeof cdsBasis;
  readonly dts: typeof dts;
  readonly zSpread: typeof zSpread;
  readonly mertonCredit: typeof mertonCredit;
  readonly volTargetWeights: typeof volTargetWeights;
  readonly rollingBeta: typeof rollingBeta;
  readonly sortino: typeof sortino;
  readonly calmar: typeof calmar;
  readonly informationRatio: typeof informationRatio;
}

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
const INV_SQRT_2 = 1 / Math.SQRT2;
const TWO_OVER_SQRT_PI = 2 / Math.sqrt(Math.PI);
const SQRT_2_OVER_PI = Math.sqrt(2 / Math.PI);
const PARKINSON_DENOM = 4 * Math.LN2;

function f64Lit(n: number): ExprNode {
  if (!Number.isFinite(n)) fail("E-TYPE", `Expected finite numeric constant, got ${String(n)}.`);
  return literal(n, t.Float64).node as unknown as ExprNode;
}

function asFloatExpr(v: QfNumInput, label: string): QfFloatExpr {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) fail("E-TYPE", `${label} must be a finite number, got ${String(v)}.`);
    return lit(v, t.Float64) as unknown as QfFloatExpr;
  }
  if (!v || typeof v !== "object") fail("E-TYPE", `${label} must be a numeric expression or finite number.`);
  const anyEx = v as unknown as { cast(type: unknown): QfFloatExpr };
  if (typeof anyEx.cast !== "function") fail("E-TYPE", `${label} must be a numeric expression or finite number.`);
  checkNumericExpr(v, label);
  return anyEx.cast(t.Float64);
}

// ---------------------------------------------------------------------------
// 1. Symbolic differentiation over core ExprNode ASTs (with constant folding)
// ---------------------------------------------------------------------------

function constOf(node: ExprNode): number | undefined {
  if (node.kind === "lit" && typeof node.value === "number" && Number.isFinite(node.value)) return node.value;
  if (node.kind === "lit" && typeof node.value === "string" && /^-?\d+(?:\.\d+)?$/.test(node.value)) {
    const n = Number(node.value);
    if (Number.isFinite(n)) return n;
  }
  if (node.kind === "cast" && (node.to === "Float64" || node.to === "Float32")) return constOf(node.arg);
  if (node.kind === "as" && (node.type === "Float64" || node.type === "Float32")) return constOf(node.arg);
  if (node.kind === "unary" && node.op === "NEG") {
    const c = constOf(node.arg);
    return c !== undefined ? -c : undefined;
  }
  return undefined;
}

const ZERO = f64Lit(0);
const ONE = f64Lit(1);
const TWO = f64Lit(2);

function mkNeg(a: ExprNode): ExprNode {
  const c = constOf(a);
  if (c !== undefined) return f64Lit(c === 0 ? 0 : -c);
  if (a.kind === "unary" && a.op === "NEG") return a.arg;
  return Object.freeze({ kind: "unary", op: "NEG", arg: a });
}

function mkBin(op: "ADD" | "SUB" | "MUL" | "DIV" | "POW" | "GT" | "LT", lhs: ExprNode, rhs: ExprNode): ExprNode {
  const lc = constOf(lhs);
  const rc = constOf(rhs);
  if (op === "ADD") {
    if (lc === 0) return rhs;
    if (rc === 0) return lhs;
    if (lc !== undefined && rc !== undefined) return f64Lit(lc + rc);
  } else if (op === "SUB") {
    if (rc === 0) return lhs;
    if (lc === 0) return mkNeg(rhs);
    if (lc !== undefined && rc !== undefined) return f64Lit(lc - rc);
  } else if (op === "MUL") {
    if (lc === 0 || rc === 0) return ZERO;
    if (lc === 1) return rhs;
    if (rc === 1) return lhs;
    if (lc === -1) return mkNeg(rhs);
    if (rc === -1) return mkNeg(lhs);
    if (lc !== undefined && rc !== undefined) return f64Lit(lc * rc);
  } else if (op === "DIV") {
    if (lc === 0) return ZERO;
    if (rc === 1) return lhs;
    if (rc === -1) return mkNeg(lhs);
    if (lc !== undefined && rc !== undefined && rc !== 0) return f64Lit(lc / rc);
  } else if (op === "POW") {
    if (rc === 0) return ONE;
    if (rc === 1) return lhs;
    if (lc === 0 && rc !== undefined && rc > 0) return ZERO;
    if (lc === 1) return ONE;
    if (lc !== undefined && rc !== undefined) {
      const p = lc ** rc;
      if (Number.isFinite(p)) return f64Lit(p);
    }
  }
  return Object.freeze({ kind: "bin", op, lhs, rhs });
}

function mkBuiltin(name: "ln" | "exp" | "sqrt" | "erf" | "erfc", arg: ExprNode): ExprNode {
  const c = constOf(arg);
  if (c !== undefined) {
    if (name === "exp") return f64Lit(Math.exp(c));
    if (name === "ln" && c > 0) return f64Lit(Math.log(c));
    if (name === "sqrt" && c >= 0) return f64Lit(Math.sqrt(c));
  }
  return Object.freeze({
    kind: "builtin",
    name,
    args: Object.freeze([arg]),
    options: Object.freeze({}),
  });
}

function mkCall(name: string, ...args: ExprNode[]): ExprNode {
  return Object.freeze({
    kind: "as",
    type: "Float64" as TypeText,
    arg: Object.freeze({
      kind: "call",
      fn: fnName(name),
      params: Object.freeze([]),
      args: Object.freeze(args),
    }),
  });
}

function toFloatNode(node: ExprNode): ExprNode {
  if (node.kind === "lit" && node.type === "Float64") return node;
  if (node.kind === "cast" && node.to === "Float64") return node;
  if (node.kind === "as" && node.type === "Float64") return node;
  return Object.freeze({ kind: "cast", arg: node, to: "Float64" as TypeText });
}

function diffNode(node: ExprNode, wrt: string): ExprNode {
  switch (node.kind) {
    case "lit":
    case "param":
    case "relativeTime":
      return ZERO;

    case "col":
      return node.name === wrt ? ONE : ZERO;

    case "cast":
      return diffNode(node.arg, wrt);

    case "as":
      return diffNode(node.arg, wrt);

    case "unary": {
      const du = diffNode(node.arg, wrt);
      if (node.op === "NEG") return mkNeg(du);
      if (node.op === "ABS") {
        if (constOf(du) === 0) return ZERO;
        const u = toFloatNode(node.arg);
        return Object.freeze({
          kind: "case",
          branches: Object.freeze([
            Object.freeze([mkBin("GT", u, ZERO), du] as const),
            Object.freeze([mkBin("LT", u, ZERO), mkNeg(du)] as const),
          ]),
          otherwise: ZERO,
        });
      }
      return fail("E-TYPE", `qf.diff() cannot differentiate unary operator ${JSON.stringify(node.op)}.`, {
        suggestion: "Differentiate smooth numeric expressions (+, -, *, /, pow, neg, abs, exp, ln, log, sqrt, sin, cos, tan, erf, erfc).",
      });
    }

    case "bin": {
      const u = toFloatNode(node.lhs);
      const v = toFloatNode(node.rhs);
      const du = diffNode(node.lhs, wrt);
      const dv = diffNode(node.rhs, wrt);
      if (node.op === "ADD") return mkBin("ADD", du, dv);
      if (node.op === "SUB") return mkBin("SUB", du, dv);
      if (node.op === "MUL") return mkBin("ADD", mkBin("MUL", du, v), mkBin("MUL", u, dv));
      if (node.op === "DIV") {
        const num = mkBin("SUB", mkBin("MUL", du, v), mkBin("MUL", u, dv));
        const den = mkBin("MUL", v, v);
        return mkBin("DIV", num, den);
      }
      if (node.op === "POW") {
        const du0 = constOf(du) === 0;
        const dv0 = constOf(dv) === 0;
        if (du0 && dv0) return ZERO;
        const vc = constOf(v);
        if (dv0 && vc !== undefined) {
          if (vc === 0) return ZERO;
          if (vc === 1) return du;
          if (vc === 2) return mkBin("MUL", mkBin("MUL", TWO, u), du);
          return mkBin("MUL", mkBin("MUL", f64Lit(vc), mkBin("POW", u, f64Lit(vc - 1))), du);
        }
        const term1 = mkBin("MUL", dv, mkBuiltin("ln", u));
        const term2 = mkBin("DIV", mkBin("MUL", v, du), u);
        return mkBin("MUL", mkBin("POW", u, v), mkBin("ADD", term1, term2));
      }
      return fail("E-TYPE", `qf.diff() cannot differentiate binary operator ${JSON.stringify(node.op)}.`, {
        suggestion: "Differentiate smooth numeric expressions (+, -, *, /, pow).",
      });
    }

    case "case": {
      const branches = node.branches.map(([cond, thenNode]) => Object.freeze([cond, diffNode(thenNode, wrt)] as const));
      const otherwise = node.otherwise ? diffNode(node.otherwise, wrt) : ZERO;
      return Object.freeze({ kind: "case", branches: Object.freeze(branches), otherwise });
    }

    case "builtin": {
      const name = node.name;
      const args = node.args;
      if (args.length === 1) {
        const u = toFloatNode(args[0]!);
        const du = diffNode(args[0]!, wrt);
        if (constOf(du) === 0) return ZERO;
        if (name === "exp") return mkBin("MUL", mkBuiltin("exp", u), du);
        if (name === "ln") return mkBin("DIV", du, u);
        if (name === "sqrt") return mkBin("DIV", du, mkBin("MUL", TWO, mkBuiltin("sqrt", u)));
        if (name === "erf") {
          return mkBin("MUL", mkBin("MUL", f64Lit(TWO_OVER_SQRT_PI), mkBuiltin("exp", mkNeg(mkBin("MUL", u, u)))), du);
        }
        if (name === "erfc") {
          return mkBin("MUL", mkBin("MUL", f64Lit(-TWO_OVER_SQRT_PI), mkBuiltin("exp", mkNeg(mkBin("MUL", u, u)))), du);
        }
      }
      return fail("E-TYPE", `qf.diff() does not have a derivative rule for built-in ${JSON.stringify(name)}.`, {
        suggestion: "Supported smooth built-ins: exp, ln, sqrt, erf, erfc.",
      });
    }

    case "call": {
      const name = String(node.fn);
      const args = node.args;
      if (args.length === 1) {
        const u = toFloatNode(args[0]!);
        const du = diffNode(args[0]!, wrt);
        if (constOf(du) === 0) return ZERO;
        if (name === "exp") return mkBin("MUL", mkBuiltin("exp", u), du);
        if (name === "log" || name === "ln") return mkBin("DIV", du, u);
        if (name === "log2") return mkBin("DIV", du, mkBin("MUL", u, f64Lit(Math.LN2)));
        if (name === "log10") return mkBin("DIV", du, mkBin("MUL", u, f64Lit(Math.LN10)));
        if (name === "sqrt") return mkBin("DIV", du, mkBin("MUL", TWO, mkBuiltin("sqrt", u)));
        if (name === "sin") return mkBin("MUL", mkCall("cos", u), du);
        if (name === "cos") return mkBin("MUL", mkNeg(mkCall("sin", u)), du);
        if (name === "tan") {
          const c = mkCall("cos", u);
          return mkBin("DIV", du, mkBin("MUL", c, c));
        }
        if (name === "erf") {
          return mkBin("MUL", mkBin("MUL", f64Lit(TWO_OVER_SQRT_PI), mkBuiltin("exp", mkNeg(mkBin("MUL", u, u)))), du);
        }
        if (name === "erfc") {
          return mkBin("MUL", mkBin("MUL", f64Lit(-TWO_OVER_SQRT_PI), mkBuiltin("exp", mkNeg(mkBin("MUL", u, u)))), du);
        }
      }
      if (args.length === 2 && name === "pow") {
        return diffNode(mkBin("POW", args[0]!, args[1]!), wrt);
      }
      return fail("E-TYPE", `qf.diff() does not have a derivative rule for function ${JSON.stringify(name)}(${args.length} args).`, {
        suggestion: "Supported smooth functions: exp, log, ln, log2, log10, sqrt, sin, cos, tan, erf, erfc, pow.",
      });
    }

    default:
      return fail("E-TYPE", `qf.diff() cannot differentiate expression node kind ${JSON.stringify(node.kind)}.`, {
        suggestion: "Differentiate pure row expressions built from columns, literals, arithmetic, when(), and smooth math functions.",
      });
  }
}

function wrtName(wrt: string | QfNumExpr): string {
  if (typeof wrt === "string") return ident(wrt);
  const node = exprOf(wrt as Typed<"row", ValidType, boolean>);
  if (node.kind === "col") return String(node.name);
  if ((node.kind === "cast" || node.kind === "as") && node.arg.kind === "col") return String(node.arg.name);
  return fail("E-TYPE", "qf.diff() wrt argument must be a column name string or column expression.");
}

/** Symbolically differentiate a numeric core `Expr` with respect to column `wrt` (§3.2, §5.6; decision 0113). */
export const diff: (expr: QfNumExpr, wrt: string | QfNumExpr) => QfFloatExpr = takes(
  "qf.diff",
  2,
  (expr: QfNumExpr, wrt: string | QfNumExpr): QfFloatExpr => {
    const node = exprOf(expr as Typed<"row", ValidType, boolean>);
    const target = wrtName(wrt);
    const deriv = diffNode(node, target);
    return rowFloat(toFloatNode(deriv));
  },
);

/** Compute symbolic partial derivatives of `expr` with respect to every named column in `wrt`. */
export const grad: <const K extends readonly string[]>(
  expr: QfNumExpr,
  wrt: K,
) => { readonly [P in K[number]]: QfFloatExpr } = takes(
  "qf.grad",
  2,
  <const K extends readonly string[]>(expr: QfNumExpr, wrt: K): { readonly [P in K[number]]: QfFloatExpr } => {
    if (!Array.isArray(wrt) || wrt.length === 0) fail("E-TYPE", "qf.grad() requires a non-empty array of column names.");
    const node = exprOf(expr as Typed<"row", ValidType, boolean>);
    const out: Record<string, QfFloatExpr> = {};
    for (const name of wrt) {
      const col = ident(name);
      out[col] = rowFloat(toFloatNode(diffNode(node, col)));
    }
    return Object.freeze(out) as { readonly [P in K[number]]: QfFloatExpr };
  },
);

// ---------------------------------------------------------------------------
// 2. Black-Scholes-Merton pricing & analytical Greeks
// ---------------------------------------------------------------------------

/** Standard normal PDF: `exp(-0.5 * x^2) / sqrt(2 * pi)` as a core Float64 `Expr`. */
export const normPdf: (x: QfNumInput) => QfFloatExpr = takes("qf.normPdf", 1, (x: QfNumInput): QfFloatExpr => {
  const xf = asFloatExpr(x, "normPdf(x)");
  const expTerm = xf.mul(xf).mul(-0.5).exp();
  return expTerm.mul(INV_SQRT_2PI) as unknown as QfFloatExpr;
});

/** Standard normal CDF: `0.5 * erfc(-x / sqrt(2))` as a core Float64 `Expr`. */
export const normCdf: (x: QfNumInput) => QfFloatExpr = takes("qf.normCdf", 1, (x: QfNumInput): QfFloatExpr => {
  const xf = asFloatExpr(x, "normCdf(x)");
  const erfcTerm = xf.mul(-INV_SQRT_2).erfc();
  return erfcTerm.mul(0.5) as unknown as QfFloatExpr;
});

function bsParts(opts: BsOptions) {
  if (!opts || typeof opts !== "object") fail("E-TYPE", "Black-Scholes options must be an object.");
  const S = asFloatExpr(opts.spot, "spot");
  const K = asFloatExpr(opts.strike, "strike");
  const r = asFloatExpr(opts.rate, "rate");
  const q = opts.dividend !== undefined ? asFloatExpr(opts.dividend, "dividend") : (lit(0, t.Float64) as unknown as QfFloatExpr);
  const sigma = asFloatExpr(opts.vol, "vol");
  const T = asFloatExpr(opts.time, "time");

  const valid = S.gt(0).and(K.gt(0)).and(sigma.gt(0)).and(T.gt(0)).and(r.notNull()).and(q.notNull());

  const sqrtT = T.sqrt() as unknown as QfFloatExpr;
  const volSqrtT = sigma.mul(sqrtT) as unknown as QfFloatExpr;
  const logSK = S.div(K).ln() as unknown as QfFloatExpr;
  const halfVolSq = sigma.mul(sigma).mul(0.5) as unknown as QfFloatExpr;
  const d1 = logSK.add(r.sub(q).add(halfVolSq).mul(T)).div(volSqrtT) as unknown as QfFloatExpr;
  const d2 = d1.sub(volSqrtT) as unknown as QfFloatExpr;

  const discR = r.mul(T).neg().exp() as unknown as QfFloatExpr;
  const discQ = opts.dividend !== undefined ? (q.mul(T).neg().exp() as unknown as QfFloatExpr) : (lit(1, t.Float64) as unknown as QfFloatExpr);

  const nd1 = normCdf(d1);
  const nd2 = normCdf(d2);
  const nNegD1 = normCdf(d1.neg() as unknown as QfFloatExpr);
  const nNegD2 = normCdf(d2.neg() as unknown as QfFloatExpr);
  const pdfD1 = normPdf(d1);

  const callPrice = S.mul(discQ).mul(nd1).sub(K.mul(discR).mul(nd2)) as unknown as QfFloatExpr;
  const putPrice = K.mul(discR).mul(nNegD2).sub(S.mul(discQ).mul(nNegD1)) as unknown as QfFloatExpr;

  const kind = opts.kind ?? "call";
  const pick = (callExpr: QfFloatExpr, putExpr: QfFloatExpr): QfFloatExpr => {
    if (kind === "call") return callExpr;
    if (kind === "put") return putExpr;
    if (typeof kind === "string") fail("E-TYPE", `kind must be "call", "put", or a string expression, got ${JSON.stringify(kind)}.`);
    const isCall = (kind as unknown as { eq(v: string): Expr<TBool, boolean> }).eq("call");
    return when([[isCall, callExpr]], putExpr) as unknown as QfFloatExpr;
  };
  const guard = (ex: QfFloatExpr): QfFloatExpr => when([[valid, ex]], null) as unknown as QfFloatExpr;

  return { S, K, r, q, sigma, T, sqrtT, volSqrtT, d1, d2, discR, discQ, nd1, nd2, nNegD1, nNegD2, pdfD1, callPrice, putPrice, pick, guard };
}

/**
 * Black-Scholes-Merton European option price as a pure core Float64 `Expr` (§5.6, decision 0113).
 * Returns `NULL` when `spot <= 0`, `strike <= 0`, `vol <= 0`, or `time <= 0`.
 */
export const bsPrice: (opts: BsOptions) => QfFloatExpr = takes(
  "qf.bsPrice",
  "1 spot strike rate vol time kind dividend",
  (opts: BsOptions): QfFloatExpr => {
    const p = bsParts(opts);
    return p.guard(p.pick(p.callPrice, p.putPrice));
  },
);

/**
 * Black-Scholes-Merton price and analytical 1st- and 2nd-order Greeks (`price`, `delta`, `gamma`, `vega`, `theta`, `rho`, `vanna`, `volga`, `charm`, `speed`).
 * Returns `NULL` when `spot <= 0`, `strike <= 0`, `vol <= 0`, or `time <= 0`.
 * Supports `convention: "math"` (default raw partial derivatives) or `"desk"` (vega/rho/vanna per +1%, volga per 1%^2, theta/charm per calendar day `/ 365`).
 */
export const bsGreeks: (opts: BsGreeksOptions) => BsGreeks = takes(
  "qf.bsGreeks",
  "1 spot strike rate vol time kind dividend convention",
  (opts: BsGreeksOptions): BsGreeks => {
    const convention = opts.convention ?? "math";
    if (convention !== "math" && convention !== "desk") {
      fail("E-TYPE", `qf.bsGreeks({ convention }) must be "math" or "desk", got ${JSON.stringify(convention)}.`);
    }
    const desk = convention === "desk";
    const p = bsParts(opts);
    const price = p.guard(p.pick(p.callPrice, p.putPrice));
    const callDelta = p.discQ.mul(p.nd1) as unknown as QfFloatExpr;
    const putDelta = p.discQ.mul(p.nd1.sub(1)) as unknown as QfFloatExpr;
    const delta = p.guard(p.pick(callDelta, putDelta));

    const gammaRaw = p.discQ.mul(p.pdfD1).div(p.S.mul(p.volSqrtT)) as unknown as QfFloatExpr;
    const vegaRaw = p.S.mul(p.discQ).mul(p.pdfD1).mul(p.sqrtT) as unknown as QfFloatExpr;

    const commonTheta = p.S.mul(p.discQ).mul(p.pdfD1).mul(p.sigma).div(p.sqrtT.mul(2)).neg() as unknown as QfFloatExpr;
    const callTheta = commonTheta
      .sub(p.r.mul(p.K).mul(p.discR).mul(p.nd2))
      .add(p.q.mul(p.S).mul(p.discQ).mul(p.nd1)) as unknown as QfFloatExpr;
    const putTheta = commonTheta
      .add(p.r.mul(p.K).mul(p.discR).mul(p.nNegD2))
      .sub(p.q.mul(p.S).mul(p.discQ).mul(p.nNegD1)) as unknown as QfFloatExpr;
    const thetaRaw = p.pick(callTheta, putTheta);

    const callRho = p.K.mul(p.T).mul(p.discR).mul(p.nd2) as unknown as QfFloatExpr;
    const putRho = p.K.mul(p.T).mul(p.discR).mul(p.nNegD2).neg() as unknown as QfFloatExpr;
    const rhoRaw = p.pick(callRho, putRho);

    // Higher-order Greeks (vanna, volga, charm, speed):
    const vannaRaw = p.discQ.mul(p.pdfD1).mul(p.d2).div(p.sigma).neg() as unknown as QfFloatExpr;
    const volgaRaw = vegaRaw.mul(p.d1).mul(p.d2).div(p.sigma) as unknown as QfFloatExpr;
    const charmCommon = p.discQ
      .mul(p.pdfD1)
      .mul(p.r.sub(p.q).mul(p.T).mul(2).sub(p.d2.mul(p.volSqrtT)))
      .div(p.T.mul(p.volSqrtT).mul(2)) as unknown as QfFloatExpr;
    const callCharm = p.q.mul(p.discQ).mul(p.nd1).sub(charmCommon) as unknown as QfFloatExpr;
    const putCharm = p.q.mul(p.discQ).mul(p.nNegD1).neg().sub(charmCommon) as unknown as QfFloatExpr;
    const charmRaw = p.pick(callCharm, putCharm);
    const speedRaw = gammaRaw.div(p.S).mul(p.d1.div(p.volSqrtT).add(1)).neg() as unknown as QfFloatExpr;

    const gamma = p.guard(gammaRaw);
    const vega = p.guard(desk ? (vegaRaw.mul(0.01) as unknown as QfFloatExpr) : vegaRaw);
    const theta = p.guard(desk ? (thetaRaw.div(365) as unknown as QfFloatExpr) : thetaRaw);
    const rho = p.guard(desk ? (rhoRaw.mul(0.01) as unknown as QfFloatExpr) : rhoRaw);
    const vanna = p.guard(desk ? (vannaRaw.mul(0.01) as unknown as QfFloatExpr) : vannaRaw);
    const volga = p.guard(desk ? (volgaRaw.mul(0.0001) as unknown as QfFloatExpr) : volgaRaw);
    const charm = p.guard(desk ? (charmRaw.div(365) as unknown as QfFloatExpr) : charmRaw);
    const speed = p.guard(speedRaw);

    return Object.freeze({ price, delta, gamma, vega, theta, rho, vanna, volga, charm, speed });
  },
);

/**
 * Staged Black-Scholes-Merton pricing & analytical Greeks `FrameFn`: materializes `sqrtT`, `discR`,
 * `discQ`, `d1`, `d2`, `pdfD1`, `nd1`, and `nd2` once per row in `.assign()` before computing all 10
 * Greeks (`<prefix>price`, `<prefix>delta`, `<prefix>gamma`, `<prefix>vega`, `<prefix>theta`, `<prefix>rho`,
 * `<prefix>vanna`, `<prefix>volga`, `<prefix>charm`, `<prefix>speed`) and dropping scratch columns.
 * Cuts transcendental calls per row from ~83 down to 6–7 while matching `bsGreeks()` to `<1e-12`,
 * returns `NULL` when `spot <= 0`, `strike <= 0`, `vol <= 0`, or `time <= 0`, and supports `convention: "math" | "desk"`.
 */
export const withBsGreeks: <
  S extends Schema = DynamicSchema,
  const Prefix extends string = "",
>(
  opts: WithBsGreeksOptions<Prefix>,
) => FrameFn<S, WithBsGreeksSchema<S, Prefix>> = takes(
  "qf.withBsGreeks",
  "1 spot strike rate vol time kind dividend convention prefix",
  <
    S extends Schema = DynamicSchema,
    const Prefix extends string = "",
  >(opts: WithBsGreeksOptions<Prefix>): FrameFn<S, WithBsGreeksSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.withBsGreeks() takes an options record.");
    const convention = opts.convention ?? "math";
    if (convention !== "math" && convention !== "desk") {
      fail("E-TYPE", `qf.withBsGreeks({ convention }) must be "math" or "desk", got ${JSON.stringify(convention)}.`);
    }
    const desk = convention === "desk";
    const kindSpec = opts.kind ?? "call";
    const prefix = opts.prefix ?? "";
    const outPrice = ident(`${prefix}price`);
    const outDelta = ident(`${prefix}delta`);
    const outGamma = ident(`${prefix}gamma`);
    const outVega = ident(`${prefix}vega`);
    const outTheta = ident(`${prefix}theta`);
    const outRho = ident(`${prefix}rho`);
    const outVanna = ident(`${prefix}vanna`);
    const outVolga = ident(`${prefix}volga`);
    const outCharm = ident(`${prefix}charm`);
    const outSpeed = ident(`${prefix}speed`);

    const colOf = (r: Readonly<Record<string, unknown>>, spec: string | number, label: string): QfFloatExpr =>
      asFloatExpr(typeof spec === "number" ? spec : (r[ident(spec)] as QfNumInput), label);
    const pick = (r: Readonly<Record<string, unknown>>, callEx: QfFloatExpr, putEx: QfFloatExpr): QfFloatExpr => {
      if (kindSpec === "call") return callEx;
      if (kindSpec === "put") return putEx;
      const isCall = (r[ident(kindSpec)] as unknown as { eq(v: string): Expr<TBool, boolean> }).eq("call");
      return when([[isCall, callEx]], putEx) as unknown as QfFloatExpr;
    };

    const sValid = "__qf_bs_ok";
    const sS = "__qf_bs_s";
    const sK = "__qf_bs_k";
    const sR = "__qf_bs_r";
    const sQ = "__qf_bs_q";
    const sSig = "__qf_bs_sig";
    const sT = "__qf_bs_t";
    const sSqrtT = "__qf_bs_st";
    const sDiscR = "__qf_bs_dr";
    const sDiscQ = "__qf_bs_dq";
    const sLogSK = "__qf_bs_lsk";
    const sVolSqrtT = "__qf_bs_vst";
    const sD1 = "__qf_bs_d1";
    const sD2 = "__qf_bs_d2";
    const sPdfD1 = "__qf_bs_pdf";
    const sNd1 = "__qf_bs_nd1";
    const sNd2 = "__qf_bs_nd2";

    return ((frame: Frame<S>) => {
      requireColOrConst(frame, opts.spot, { numeric: true, caller: "qf.withBsGreeks", label: "spot" });
      requireColOrConst(frame, opts.strike, { numeric: true, caller: "qf.withBsGreeks", label: "strike" });
      requireColOrConst(frame, opts.rate, { numeric: true, caller: "qf.withBsGreeks", label: "rate" });
      requireColOrConst(frame, opts.vol, { numeric: true, caller: "qf.withBsGreeks", label: "vol" });
      requireColOrConst(frame, opts.time, { numeric: true, caller: "qf.withBsGreeks", label: "time" });
      if (opts.dividend !== undefined) requireColOrConst(frame, opts.dividend, { numeric: true, caller: "qf.withBsGreeks", label: "dividend" });
      if (kindSpec !== "call" && kindSpec !== "put") requireCol(frame, kindSpec, { caller: "qf.withBsGreeks", label: "kind" });

      return frame
        .untyped()
        .assign((r) => {
          const rec = r as unknown as Readonly<Record<string, unknown>>;
          const S = colOf(rec, opts.spot, "spot");
          const K = colOf(rec, opts.strike, "strike");
          const rate = colOf(rec, opts.rate, "rate");
          const q = opts.dividend !== undefined ? colOf(rec, opts.dividend, "dividend") : (lit(0, t.Float64) as unknown as QfFloatExpr);
          const sig = colOf(rec, opts.vol, "vol");
          const T = colOf(rec, opts.time, "time");
          const ok = S.gt(0).and(K.gt(0)).and(sig.gt(0)).and(T.gt(0)).and(rate.notNull()).and(q.notNull());
          const safeS = when([[S.gt(0), S]], lit(1, t.Float64)) as unknown as QfFloatExpr;
          const safeK = when([[K.gt(0), K]], lit(1, t.Float64)) as unknown as QfFloatExpr;
          const safeSig = when([[sig.gt(0), sig]], lit(1, t.Float64)) as unknown as QfFloatExpr;
          const safeT = when([[T.gt(0), T]], lit(1, t.Float64)) as unknown as QfFloatExpr;
          return {
            [sValid]: when([[ok, lit(1, t.Float64)]], lit(0, t.Float64)),
            [sS]: safeS,
            [sK]: safeK,
            [sR]: rate,
            [sQ]: q,
            [sSig]: safeSig,
            [sT]: safeT,
            [sSqrtT]: safeT.sqrt(),
            [sDiscR]: rate.mul(safeT).neg().exp(),
            [sDiscQ]: opts.dividend !== undefined ? q.mul(safeT).neg().exp() : lit(1, t.Float64),
            [sLogSK]: safeS.div(safeK).ln(),
          };
        })
        .untyped()
        .assign((r) => {
          const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
          const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          return { [sVolSqrtT]: sig.mul(st) };
        })
        .untyped()
        .assign((r) => {
          const rate = r[sR]!.cast(t.Float64) as unknown as QfFloatExpr;
          const q = r[sQ]!.cast(t.Float64) as unknown as QfFloatExpr;
          const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
          const T = r[sT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const lsk = r[sLogSK]!.cast(t.Float64) as unknown as QfFloatExpr;
          const vst = r[sVolSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          return { [sD1]: lsk.add(rate.sub(q).add(sig.mul(sig).mul(0.5)).mul(T)).div(vst) };
        })
        .untyped()
        .assign((r) => {
          const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const vst = r[sVolSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          return { [sD2]: d1.sub(vst) };
        })
        .untyped()
        .assign((r) => {
          const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
          return {
            [sPdfD1]: normPdf(d1),
            [sNd1]: normCdf(d1),
            [sNd2]: normCdf(d2),
          };
        })
        .untyped()
        .assign((r) => {
          const rec = r as unknown as Readonly<Record<string, unknown>>;
          const ok = r[sValid]!.cast(t.Float64).gt(0.5);
          const guard = (ex: QfFloatExpr): QfFloatExpr => when([[ok, ex]], null) as unknown as QfFloatExpr;
          const S = r[sS]!.cast(t.Float64) as unknown as QfFloatExpr;
          const K = r[sK]!.cast(t.Float64) as unknown as QfFloatExpr;
          const rate = r[sR]!.cast(t.Float64) as unknown as QfFloatExpr;
          const q = r[sQ]!.cast(t.Float64) as unknown as QfFloatExpr;
          const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
          const T = r[sT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const dr = r[sDiscR]!.cast(t.Float64) as unknown as QfFloatExpr;
          const dq = r[sDiscQ]!.cast(t.Float64) as unknown as QfFloatExpr;
          const vst = r[sVolSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
          const pdf = r[sPdfD1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const nd1 = r[sNd1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const nd2 = r[sNd2]!.cast(t.Float64) as unknown as QfFloatExpr;
          const nNegD1 = lit(1, t.Float64).sub(nd1) as unknown as QfFloatExpr;
          const nNegD2 = lit(1, t.Float64).sub(nd2) as unknown as QfFloatExpr;

          const callPx = S.mul(dq).mul(nd1).sub(K.mul(dr).mul(nd2)) as unknown as QfFloatExpr;
          const putPx = K.mul(dr).mul(nNegD2).sub(S.mul(dq).mul(nNegD1)) as unknown as QfFloatExpr;
          const callDelta = dq.mul(nd1) as unknown as QfFloatExpr;
          const putDelta = dq.mul(nd1.sub(1)) as unknown as QfFloatExpr;
          const gamma = dq.mul(pdf).div(S.mul(vst)) as unknown as QfFloatExpr;
          const vegaRaw = S.mul(dq).mul(pdf).mul(st) as unknown as QfFloatExpr;

          const commonTheta = S.mul(dq).mul(pdf).mul(sig).div(st.mul(2)).neg() as unknown as QfFloatExpr;
          const callTheta = commonTheta.sub(rate.mul(K).mul(dr).mul(nd2)).add(q.mul(S).mul(dq).mul(nd1)) as unknown as QfFloatExpr;
          const putTheta = commonTheta.add(rate.mul(K).mul(dr).mul(nNegD2)).sub(q.mul(S).mul(dq).mul(nNegD1)) as unknown as QfFloatExpr;
          const thetaRaw = pick(rec, callTheta, putTheta);

          const callRho = K.mul(T).mul(dr).mul(nd2) as unknown as QfFloatExpr;
          const putRho = K.mul(T).mul(dr).mul(nNegD2).neg() as unknown as QfFloatExpr;
          const rhoRaw = pick(rec, callRho, putRho);

          const vannaRaw = dq.mul(pdf).mul(d2).div(sig).neg() as unknown as QfFloatExpr;
          const charmCommon = dq
            .mul(pdf)
            .mul(rate.sub(q).mul(T).mul(2).sub(d2.mul(vst)))
            .div(T.mul(vst).mul(2)) as unknown as QfFloatExpr;
          const callCharm = q.mul(dq).mul(nd1).sub(charmCommon) as unknown as QfFloatExpr;
          const putCharm = q.mul(dq).mul(nNegD1).neg().sub(charmCommon) as unknown as QfFloatExpr;
          const charmRaw = pick(rec, callCharm, putCharm);

          return {
            [outPrice]: guard(pick(rec, callPx, putPx)),
            [outDelta]: guard(pick(rec, callDelta, putDelta)),
            [outGamma]: guard(gamma),
            [outVega]: guard(desk ? (vegaRaw.mul(0.01) as unknown as QfFloatExpr) : vegaRaw),
            [outTheta]: guard(desk ? (thetaRaw.div(365) as unknown as QfFloatExpr) : thetaRaw),
            [outRho]: guard(desk ? (rhoRaw.mul(0.01) as unknown as QfFloatExpr) : rhoRaw),
            [outVanna]: guard(desk ? (vannaRaw.mul(0.01) as unknown as QfFloatExpr) : vannaRaw),
            [outCharm]: guard(desk ? (charmRaw.div(365) as unknown as QfFloatExpr) : charmRaw),
          };
        })
        .untyped()
        .assign((r) => {
          const ok = r[sValid]!.cast(t.Float64).gt(0.5);
          const S = r[sS]!.cast(t.Float64) as unknown as QfFloatExpr;
          const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
          const vst = r[sVolSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
          const gamma = r[outGamma]!.cast(t.Float64) as unknown as QfFloatExpr;
          const vega = r[outVega]!.cast(t.Float64) as unknown as QfFloatExpr;
          // Note: when desk=true, `outVega` is already scaled by 0.01, so multiplying by an extra 0.01 gives 0.0001 total for volga.
          const volgaBase = vega.mul(d1).mul(d2).div(sig) as unknown as QfFloatExpr;
          const volga = desk ? (volgaBase.mul(0.01) as unknown as QfFloatExpr) : volgaBase;
          const speed = gamma.div(S).mul(d1.div(vst).add(1)).neg() as unknown as QfFloatExpr;
          return {
            [outVolga]: when([[ok, volga]], null),
            [outSpeed]: when([[ok, speed]], null),
          };
        })
        .untyped()
        .drop(
          sValid as never,
          sS as never,
          sK as never,
          sR as never,
          sQ as never,
          sSig as never,
          sT as never,
          sSqrtT as never,
          sDiscR as never,
          sDiscQ as never,
          sLogSK as never,
          sVolSqrtT as never,
          sD1 as never,
          sD2 as never,
          sPdfD1 as never,
          sNd1 as never,
          sNd2 as never,
        )
        .typed<WithBsGreeksSchema<S, Prefix>>();
    }) as FrameFn<S, WithBsGreeksSchema<S, Prefix>>;
  },
);

// ---------------------------------------------------------------------------
// 3. Linear-AST Newton-Raphson root solver & implied volatility (§5.6)
// ---------------------------------------------------------------------------

function clampExpr(x: QfFloatExpr, minVal?: QfNumInput, maxVal?: QfNumInput): QfFloatExpr {
  let out = x;
  if (minVal !== undefined) {
    const lo = asFloatExpr(minVal, "min");
    out = when([[out.lt(lo), lo]], out) as unknown as QfFloatExpr;
  }
  if (maxVal !== undefined) {
    const hi = asFloatExpr(maxVal, "max");
    out = when([[out.gt(hi), hi]], out) as unknown as QfFloatExpr;
  }
  return out;
}

/**
 * Unrolled safeguarded Newton-Raphson root solver as a `FrameFn` returning structured diagnostics
 * (`<as>`, `<as>_residual`, `<as>_converged`, §5.6).
 *
 * Uses chained `.assign()` stages over an internal column so AST size stays strictly linear O(iterations)
 * (L13). When `df` is omitted, `f(r, x)` is differentiated symbolically with `qf.diff()`.
 */
export const solveRoot: <
  S extends Schema = DynamicSchema,
  const As extends string = "",
>(
  opts: SolveRootOptions<S, As>,
) => FrameFn<S, SolveRootSchema<S, As>> = takes(
  "qf.solveRoot",
  "1 as f df initial target iterations tolerance min max nullOnNonConverged",
  <
    S extends Schema = DynamicSchema,
    const As extends string = "",
  >(opts: SolveRootOptions<S, As>): FrameFn<S, SolveRootSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.solveRoot() takes an options record.");
    if (typeof opts.f !== "function") fail("E-TYPE", "qf.solveRoot() requires a callback `f: (r, x) => Expr`.");
    const iterations = opts.iterations ?? 8;
    if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 16) {
      fail("E-TYPE", `qf.solveRoot({ iterations }) must be an integer between 1 and 16, got ${String(iterations)}.`);
    }
    const tolerance = opts.tolerance ?? 1e-8;
    if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance <= 0) {
      fail("E-TYPE", `qf.solveRoot({ tolerance }) must be a positive finite number, got ${String(tolerance)}.`);
    }
    const nullOnNonConverged = opts.nullOnNonConverged ?? false;
    if (typeof nullOnNonConverged !== "boolean") {
      fail("E-TYPE", `qf.solveRoot({ nullOnNonConverged }) must be a boolean, got ${typeof nullOnNonConverged}.`);
    }
    const minDeriv = 1e-12;
    const outName = opts.as ? ident(opts.as) : "value";
    const residualName = opts.as ? `${outName}_residual` : "residual";
    const convergedName = opts.as ? `${outName}_converged` : "converged";
    const scratchX = "__qf_root_x";
    const scratchFx = "__qf_root_fx";
    const scratchDfx = "__qf_root_dfx";
    const scratchStep = "__qf_root_step";

    return ((frame: Frame<S>) => {
      let cur: Frame<DynamicSchema> = frame.untyped();

      cur = cur
        .assign((r) => {
          const rs = r as unknown as RowOf<S>;
          const initRaw = typeof opts.initial === "function" ? opts.initial(rs) : opts.initial;
          const initEx = clampExpr(asFloatExpr(initRaw, "initial"), opts.min, opts.max);
          return { [scratchX]: initEx };
        })
        .untyped();

      for (let i = 0; i < iterations; i++) {
        // Stage A: materialize f(x) - target and df(x) once so downstream step/clamp never duplicate ASTs.
        cur = cur
          .assign((r) => {
            const rs = r as unknown as RowOf<S>;
            const x = r[scratchX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const target = opts.target !== undefined
              ? asFloatExpr(typeof opts.target === "function" ? opts.target(rs) : opts.target, "target")
              : (lit(0, t.Float64) as unknown as QfFloatExpr);
            const fx = asFloatExpr(opts.f(rs, x), "f(r, x)").sub(target) as unknown as QfFloatExpr;
            const dfx = opts.df ? asFloatExpr(opts.df(rs, x), "df(r, x)") : diff(fx, scratchX);
            return { [scratchFx]: fx, [scratchDfx]: dfx };
          })
          .untyped();

        // Stage B: compute safeguarded Newton candidate once, then clamp/freeze in Stage C.
        cur = cur
          .assign((r) => {
            const x = r[scratchX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const fx = r[scratchFx]!.cast(t.Float64) as unknown as QfFloatExpr;
            const dfx = r[scratchDfx]!.cast(t.Float64) as unknown as QfFloatExpr;
            const step = when([[dfx.abs().gt(minDeriv), x.sub(fx.div(dfx))]], x) as unknown as QfFloatExpr;
            return { [scratchStep]: step };
          })
          .untyped();

        cur = cur
          .assign((r) => {
            const x = r[scratchX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const fx = r[scratchFx]!.cast(t.Float64) as unknown as QfFloatExpr;
            const step = r[scratchStep]!.cast(t.Float64) as unknown as QfFloatExpr;
            const nextX = when([[fx.abs().le(tolerance), x]], clampExpr(step, opts.min, opts.max)) as unknown as QfFloatExpr;
            return { [scratchX]: nextX };
          })
          .untyped();
      }

      // Final residual & convergence diagnostics (materialize residual once).
      cur = cur
        .assign((r) => {
          const rs = r as unknown as RowOf<S>;
          const x = r[scratchX]!.cast(t.Float64) as unknown as QfFloatExpr;
          const target = opts.target !== undefined
            ? asFloatExpr(typeof opts.target === "function" ? opts.target(rs) : opts.target, "target")
            : (lit(0, t.Float64) as unknown as QfFloatExpr);
          const residual = asFloatExpr(opts.f(rs, x), "f(r, x)").sub(target) as unknown as QfFloatExpr;
          return { [scratchFx]: residual };
        })
        .untyped();

      cur = cur
        .assign((r) => {
          const x = r[scratchX]!.cast(t.Float64) as unknown as QfFloatExpr;
          const residual = r[scratchFx]!.cast(t.Float64) as unknown as QfFloatExpr;
          const conv = residual.abs().le(tolerance);
          return {
            [outName]: nullOnNonConverged ? when([[conv, x]], null) : x,
            [residualName]: residual,
            [convergedName]: conv,
          };
        })
        .untyped();

      return cur.drop(scratchX as never, scratchFx as never, scratchDfx as never, scratchStep as never).typed<SolveRootSchema<S, As>>();
    }) as FrameFn<S, SolveRootSchema<S, As>>;
  },
);

/**
 * Solve Black-Scholes implied volatility per row via safeguarded Newton-Raphson with analytical Vega,
 * precomputing loop-invariant discount and moneyness terms once so SQL stays compact and strictly O(iterations).
 * Returns structured diagnostics (`<as>`, `<as>_residual`, `<as>_converged`; default `as: "iv"`).
 */
export const impliedVol: <
  S extends Schema = DynamicSchema,
  const As extends string = "iv",
>(
  opts: ImpliedVolOptions<As>,
) => FrameFn<S, ImpliedVolSchema<S, As>> = takes(
  "qf.impliedVol",
  "1 price spot strike rate time kind dividend as initial min max iterations tolerance nullOnNonConverged",
  <
    S extends Schema = DynamicSchema,
    const As extends string = "iv",
  >(opts: ImpliedVolOptions<As>): FrameFn<S, ImpliedVolSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.impliedVol() takes an options record.");
    const iterations = opts.iterations ?? 10;
    if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 16) {
      fail("E-TYPE", `qf.impliedVol({ iterations }) must be an integer between 1 and 16, got ${String(iterations)}.`);
    }
    const tolerance = opts.tolerance ?? 1e-8;
    if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance <= 0) {
      fail("E-TYPE", `qf.impliedVol({ tolerance }) must be a positive finite number, got ${String(tolerance)}.`);
    }
    const nullOnNonConverged = opts.nullOnNonConverged ?? true;
    if (typeof nullOnNonConverged !== "boolean") {
      fail("E-TYPE", `qf.impliedVol({ nullOnNonConverged }) must be a boolean, got ${typeof nullOnNonConverged}.`);
    }
    const minVol = opts.min ?? 1e-4;
    const maxVol = opts.max ?? 5.0;
    const initVol = opts.initial ?? 0.25;
    const minDeriv = 1e-12;
    const outName = ident(opts.as ?? "iv");
    const residualName = `${outName}_residual`;
    const convergedName = `${outName}_converged`;

    const colOf = (r: Readonly<Record<string, unknown>>, spec: string | number, label: string): QfFloatExpr =>
      asFloatExpr(typeof spec === "number" ? spec : (r[ident(spec)] as QfNumInput), label);
    const kindSpec = opts.kind ?? "call";
    const pickPrice = (r: Readonly<Record<string, unknown>>, callEx: QfFloatExpr, putEx: QfFloatExpr): QfFloatExpr => {
      if (kindSpec === "call") return callEx;
      if (kindSpec === "put") return putEx;
      const isCall = (r[ident(kindSpec)] as unknown as { eq(v: string): Expr<TBool, boolean> }).eq("call");
      return when([[isCall, callEx]], putEx) as unknown as QfFloatExpr;
    };

    const sX = "__qf_iv_x";
    const sSDq = "__qf_iv_sdq";
    const sKDr = "__qf_iv_kdr";
    const sSqrtT = "__qf_iv_st";
    const sLogDrift = "__qf_iv_ld";
    const sHalfT = "__qf_iv_ht";
    const sMkt = "__qf_iv_mkt";
    const sD1 = "__qf_iv_d1";
    const sD2 = "__qf_iv_d2";
    const sFx = "__qf_iv_fx";
    const sVega = "__qf_iv_vg";
    const sStep = "__qf_iv_step";

    return ((frame: Frame<S>) => {
      requireColOrConst(frame, opts.price, { numeric: true, caller: "qf.impliedVol", label: "price" });
      requireColOrConst(frame, opts.spot, { numeric: true, caller: "qf.impliedVol", label: "spot" });
      requireColOrConst(frame, opts.strike, { numeric: true, caller: "qf.impliedVol", label: "strike" });
      requireColOrConst(frame, opts.rate, { numeric: true, caller: "qf.impliedVol", label: "rate" });
      requireColOrConst(frame, opts.time, { numeric: true, caller: "qf.impliedVol", label: "time" });
      if (opts.dividend !== undefined) requireColOrConst(frame, opts.dividend, { numeric: true, caller: "qf.impliedVol", label: "dividend" });
      if (kindSpec !== "call" && kindSpec !== "put") requireCol(frame, kindSpec, { caller: "qf.impliedVol", label: "kind" });
      let cur: Frame<DynamicSchema> = frame.untyped();

      // Precompute loop-invariant Black-Scholes terms once per row.
      cur = cur
        .assign((r) => {
          const rec = r as unknown as Readonly<Record<string, unknown>>;
          const S = colOf(rec, opts.spot, "spot");
          const K = colOf(rec, opts.strike, "strike");
          const rate = colOf(rec, opts.rate, "rate");
          const div = opts.dividend !== undefined ? colOf(rec, opts.dividend, "dividend") : (lit(0, t.Float64) as unknown as QfFloatExpr);
          const T = colOf(rec, opts.time, "time");
          const mkt = colOf(rec, opts.price, "price");
          const discR = rate.mul(T).neg().exp() as unknown as QfFloatExpr;
          const discQ = opts.dividend !== undefined ? (div.mul(T).neg().exp() as unknown as QfFloatExpr) : (lit(1, t.Float64) as unknown as QfFloatExpr);
          return {
            [sSDq]: S.mul(discQ),
            [sKDr]: K.mul(discR),
            [sSqrtT]: T.sqrt(),
            [sLogDrift]: S.div(K).ln().add(rate.sub(div).mul(T)),
            [sHalfT]: T.mul(0.5),
            [sMkt]: mkt,
            [sX]: clampExpr(asFloatExpr(initVol, "initial"), minVol, maxVol),
          };
        })
        .untyped();

      const evalD1D2 = (c: Frame<DynamicSchema>): Frame<DynamicSchema> =>
        c
          .assign((r) => {
            const x = r[sX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
            const ld = r[sLogDrift]!.cast(t.Float64) as unknown as QfFloatExpr;
            const ht = r[sHalfT]!.cast(t.Float64) as unknown as QfFloatExpr;
            const d1 = ld.add(x.mul(x).mul(ht)).div(x.mul(st)) as unknown as QfFloatExpr;
            return { [sD1]: d1 };
          })
          .untyped()
          .assign((r) => {
            const x = r[sX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
            const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
            return { [sD2]: d1.sub(x.mul(st)) };
          })
          .untyped();

      for (let i = 0; i < iterations; i++) {
        cur = evalD1D2(cur);
        cur = cur
          .assign((r) => {
            const rec = r as unknown as Readonly<Record<string, unknown>>;
            const sdq = r[sSDq]!.cast(t.Float64) as unknown as QfFloatExpr;
            const kdr = r[sKDr]!.cast(t.Float64) as unknown as QfFloatExpr;
            const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
            const mkt = r[sMkt]!.cast(t.Float64) as unknown as QfFloatExpr;
            const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
            const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
            const callPx = sdq.mul(normCdf(d1)).sub(kdr.mul(normCdf(d2))) as unknown as QfFloatExpr;
            const putPx = kdr.mul(normCdf(d2.neg() as unknown as QfFloatExpr)).sub(sdq.mul(normCdf(d1.neg() as unknown as QfFloatExpr))) as unknown as QfFloatExpr;
            const fx = pickPrice(rec, callPx, putPx).sub(mkt) as unknown as QfFloatExpr;
            const vega = sdq.mul(normPdf(d1)).mul(st) as unknown as QfFloatExpr;
            return { [sFx]: fx, [sVega]: vega };
          })
          .untyped()
          .assign((r) => {
            const x = r[sX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const fx = r[sFx]!.cast(t.Float64) as unknown as QfFloatExpr;
            const vega = r[sVega]!.cast(t.Float64) as unknown as QfFloatExpr;
            return { [sStep]: when([[vega.abs().gt(minDeriv), x.sub(fx.div(vega))]], x) };
          })
          .untyped()
          .assign((r) => {
            const x = r[sX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const fx = r[sFx]!.cast(t.Float64) as unknown as QfFloatExpr;
            const step = r[sStep]!.cast(t.Float64) as unknown as QfFloatExpr;
            return { [sX]: when([[fx.abs().le(tolerance), x]], clampExpr(step, minVol, maxVol)) };
          })
          .untyped();
      }

      cur = evalD1D2(cur);
      cur = cur
        .assign((r) => {
          const rec = r as unknown as Readonly<Record<string, unknown>>;
          const sdq = r[sSDq]!.cast(t.Float64) as unknown as QfFloatExpr;
          const kdr = r[sKDr]!.cast(t.Float64) as unknown as QfFloatExpr;
          const mkt = r[sMkt]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
          const callPx = sdq.mul(normCdf(d1)).sub(kdr.mul(normCdf(d2))) as unknown as QfFloatExpr;
          const putPx = kdr.mul(normCdf(d2.neg() as unknown as QfFloatExpr)).sub(sdq.mul(normCdf(d1.neg() as unknown as QfFloatExpr))) as unknown as QfFloatExpr;
          return { [sFx]: pickPrice(rec, callPx, putPx).sub(mkt) };
        })
        .untyped()
        .assign((r) => {
          const x = r[sX]!.cast(t.Float64) as unknown as QfFloatExpr;
          const residual = r[sFx]!.cast(t.Float64) as unknown as QfFloatExpr;
          const conv = residual.abs().le(tolerance);
          return {
            [outName]: nullOnNonConverged ? when([[conv, x]], null) : x,
            [residualName]: residual,
            [convergedName]: conv,
          };
        })
        .untyped();

      return cur
        .drop(
          sX as never,
          sSDq as never,
          sKDr as never,
          sSqrtT as never,
          sLogDrift as never,
          sHalfT as never,
          sMkt as never,
          sD1 as never,
          sD2 as never,
          sFx as never,
          sVega as never,
          sStep as never,
        )
        .typed<ImpliedVolSchema<S, As>>();
    }) as FrameFn<S, ImpliedVolSchema<S, As>>;
  },
);

// ---------------------------------------------------------------------------
// 4. Microstructure & portfolio transforms
// ---------------------------------------------------------------------------

/**
 * Join `trades` to `quotes` with a causal backward `asofJoin` and compute quote `mid`, `spread`,
 * signed `slippage` (`+1` for buy, `-1` for sell), and `slippage_bps` (`spec/contracts.ts` §12).
 */
export const executionVsMid: <
  L extends AnyFrame,
  R extends AnyFrame,
  const On extends string = "sym",
  const RS extends string = "_right",
  const P extends string = "px",
  const B extends string = "bid",
  const A extends string = "ask",
>(
  trades: L,
  quotes: R,
  opts?: ExecutionVsMidOptions<On, RS, P, B, A>,
) => Frame<ExecutionVsMidSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, On, RS, P, B, A>> = takes(
  "qf.executionVsMid",
  "3 on time side price bid ask tolerance tieBreak suffix",
  <
    L extends AnyFrame,
    R extends AnyFrame,
    const On extends string = "sym",
    const RS extends string = "_right",
    const P extends string = "px",
    const B extends string = "bid",
    const A extends string = "ask",
  >(
    trades: L,
    quotes: R,
    opts: ExecutionVsMidOptions<On, RS, P, B, A> = {},
  ): Frame<ExecutionVsMidSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, On, RS, P, B, A>> => {
    const on = opts.on ?? "sym";
    const time = opts.time ?? ["ts", "ts"];
    const priceCol = ident(opts.price ?? "px");
    const bidCol = ident(opts.bid ?? "bid");
    const askCol = ident(opts.ask ?? "ask");
    const sideCol = opts.side ? ident(opts.side) : undefined;
    const tieBreak = opts.tieBreak ?? "unique";

    const onList = Array.isArray(on) ? on.map(ident) : [ident(on as string)];
    const [leftTime, rightTime] = typeof time === "string" ? [ident(time), ident(time)] : [ident(time[0]), ident(time[1])];
    for (const c of onList) {
      requireCol(trades, c, { caller: "qf.executionVsMid", label: "on" });
      requireCol(quotes, c, { caller: "qf.executionVsMid", label: "on" });
    }
    requireCol(trades, leftTime, { caller: "qf.executionVsMid", label: "time" });
    requireCol(quotes, rightTime, { caller: "qf.executionVsMid", label: "time" });
    const pxMeta = requireCol(trades, priceCol, { numeric: true, caller: "qf.executionVsMid", label: "price" });
    if (sideCol) requireCol(trades, sideCol, { caller: "qf.executionVsMid", label: "side" });
    const bidMeta = requireCol(quotes, bidCol, { numeric: true, caller: "qf.executionVsMid", label: "bid" });
    const askMeta = requireCol(quotes, askCol, { numeric: true, caller: "qf.executionVsMid", label: "ask" });
    if (tieBreak !== "unique") {
      const tbList = Array.isArray(tieBreak) ? tieBreak : [tieBreak];
      for (const c of tbList) requireCol(quotes, c, { caller: "qf.executionVsMid", label: "tieBreak" });
    }

    const priceInputs = [pxMeta, bidMeta, askMeta];
    const useDecimal =
      priceInputs.some(isDecimalCol) &&
      priceInputs.every((c) => c !== undefined && (c.rt.kind === "decimal" || c.rt.kind === "int")) &&
      Math.max(...priceInputs.map((c) => c?.rt.scale ?? 0)) <= 36;

    const joined = trades
      .untyped()
      .asofJoin(quotes.untyped(), {
        on: on as never,
        time: (typeof time === "string" ? [time, time] : time) as never,
        direction: "backward",
        how: "left",
        tieBreak: tieBreak as never,
        ...(opts.tolerance !== undefined ? { tolerance: opts.tolerance } : {}),
        ...(opts.suffix !== undefined ? { suffix: opts.suffix } : {}),
      })
      .untyped();

    return joined
      .assign((r) => {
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
      })
      .typed<ExecutionVsMidSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, On, RS, P, B, A>>();
  },
);

/**
 * Causal running peak and drawdown (`<prefix>peak`, `<prefix>drawdown`, `<prefix>drawdown_pct`).
 * Certified causal by `checkCausal()`.
 */
export const drawdown: <
  S extends Schema,
  const K extends NumericKey<S>,
  const Prefix extends string = "",
>(
  opts: DrawdownOptions<S, K, Prefix>,
) => FrameFn<S, DrawdownSchema<S, K, Prefix>> = takes(
  "qf.drawdown",
  "1 value on by orderBy prefix",
  <
    S extends Schema,
    const K extends NumericKey<S>,
    const Prefix extends string = "",
  >(opts: DrawdownOptions<S, K, Prefix>): FrameFn<S, DrawdownSchema<S, K, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.drawdown() takes an options record.");
    const valCol = ident(opts.value);
    const prefix = opts.prefix ?? "";
    const peakName = `${prefix}peak`;
    const ddName = `${prefix}drawdown`;
    const ddPctName = `${prefix}drawdown_pct`;
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const orderSpec = opts.orderBy ?? (opts.on ? [asc(ident(opts.on as string))] : undefined);

    return ((frame: Frame<S>) => {
      const valMeta = requireCol(frame, valCol, { numeric: true, caller: "qf.drawdown", label: "value" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.drawdown", label: "by" });
      if (opts.on !== undefined) requireCol(frame, opts.on as string, { caller: "qf.drawdown", label: "on" });
      const keepDecimal = isDecimalCol(valMeta);
      const u = frame.untyped();
      const cumOpts = {
        ...(byList ? { by: byList } : {}),
        ...(orderSpec ? { orderBy: orderSpec } : {}),
      };
      return u
        .assign((r) => ({
          [peakName]: (keepDecimal ? r[valCol]! : r[valCol]!.cast(t.Float64).nanToNull()).max().cum(cumOpts),
        }))
        .untyped()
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
        })
        .typed<DrawdownSchema<S, K, Prefix>>();
    }) as FrameFn<S, DrawdownSchema<S, K, Prefix>>;
  },
);

/**
 * Causal trailing realized volatility over log-returns (`ln(p_t / p_{t-1})`), annualized by `sqrt(annualize)`
 * (default `252`). Certified causal by `checkCausal()`.
 */
export const realizedVol: <
  S extends Schema,
  const K extends NumericKey<S>,
  const As extends string = "realized_vol",
>(
  opts: RealizedVolOptions<S, K, As>,
) => FrameFn<S, RealizedVolSchema<S, As>> = takes(
  "qf.realizedVol",
  "1 price on by orderBy window rows minPeriods annualize ddof method zeroMean as",
  <
    S extends Schema,
    const K extends NumericKey<S>,
    const As extends string = "realized_vol",
  >(opts: RealizedVolOptions<S, K, As>): FrameFn<S, RealizedVolSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.realizedVol() takes an options record.");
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
    const orderSpec = opts.orderBy ?? (opts.on ? [asc(ident(opts.on as string))] : undefined);
    const scratchRet = "__qf_log_ret";
    const scratchRetSq = "__qf_log_ret_sq";
    const scratchMeanSq = "__qf_mean_ret_sq";

    return ((frame: Frame<S>) => {
      requireCol(frame, priceCol, { numeric: true, caller: "qf.realizedVol", label: "price" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.realizedVol", label: "by" });
      if (opts.on !== undefined) requireCol(frame, opts.on as string, { caller: "qf.realizedVol", label: "on" });
      const u = frame.untyped();
      const shiftOpts = {
        ...(byList ? { by: byList } : {}),
        ...(orderSpec ? { orderBy: orderSpec } : {}),
      };
      const rows = opts.window === undefined ? (opts.rows ?? 20) : undefined;
      const minPeriods = opts.minPeriods ?? (rows !== undefined && rows < 2 ? 1 : 2);
      const rollOpts =
        opts.window !== undefined
          ? {
              window: opts.window,
              ...(opts.on ? { on: ident(opts.on as string) } : {}),
              ...(byList ? { by: byList } : {}),
              minPeriods,
            }
          : {
              rows: rows!,
              ...(byList ? { by: byList } : {}),
              ...(orderSpec ? { orderBy: orderSpec } : {}),
              minPeriods,
            };
      const withRet = u
        .assign((r) => {
          const px = r[priceCol]!.cast(t.Float64).nanToNull();
          const prev = px.shift(1, shiftOpts);
          const retExpr =
            method === "simple"
              ? when([[prev.notNull().and(prev.gt(0)).and(px.notNull()), px.sub(prev).div(prev)]], null)
              : when([[prev.notNull().and(prev.gt(0)).and(px.notNull()).and(px.gt(0)), px.div(prev).ln()]], null);
          return { [scratchRet]: retExpr };
        })
        .untyped();

      if (zeroMean) {
        return withRet
          .assign((r) => {
            const ret = r[scratchRet]!.cast(t.Float64);
            return { [scratchRetSq]: ret.mul(ret) };
          })
          .untyped()
          .assign((r) => ({
            [scratchMeanSq]: r[scratchRetSq]!.cast(t.Float64).mean().roll(rollOpts as never),
          }))
          .untyped()
          .assign((r) => {
            const m = r[scratchMeanSq]!.cast(t.Float64);
            return {
              [outCol]: when([[m.notNull().and(m.ge(0)), m.sqrt().mul(scale)]], null),
            };
          })
          .untyped()
          .drop(scratchRet as never, scratchRetSq as never, scratchMeanSq as never)
          .typed<RealizedVolSchema<S, As>>();
      }

      return withRet
        .assign((r) => ({
          [outCol]: r[scratchRet]!.cast(t.Float64).std({ ddof: opts.ddof ?? 1 }).roll(rollOpts as never).mul(scale),
        }))
        .untyped()
        .drop(scratchRet as never)
        .typed<RealizedVolSchema<S, As>>();
    }) as FrameFn<S, RealizedVolSchema<S, As>>;
  },
);

/**
 * Annualized Sharpe ratio aggregate reduction: `((mean(r) - rf) / std(r)) * sqrt(annualize)`.
 * Composes directly inside `.agg(...)` or `.groupBy(...).agg(...)`.
 */
export const sharpe: (opts: SharpeOptions) => Agg<TFloat, true> = takes(
  "qf.sharpe",
  "1 returns riskFree annualize ddof",
  (opts: SharpeOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.sharpe() takes an options record.");
    const ret = asFloatExpr(opts.returns, "returns");
    const rf = opts.riskFree ?? 0;
    if (typeof rf !== "number" || !Number.isFinite(rf)) fail("E-TYPE", `qf.sharpe({ riskFree }) must be a finite number.`);
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.sharpe({ annualize }) must be a positive finite number.`);
    }
    const scale = Math.sqrt(annualize);
    const meanEx = rf === 0 ? ret.mean() : ret.mean().sub(rf);
    const stdEx = ret.std({ ddof: opts.ddof ?? 1 });
    return meanEx.div(stdEx).mul(scale) as unknown as Agg<TFloat, true>;
  },
);

// ---------------------------------------------------------------------------
// 5. Volatility surface, term-structure, regime & sizing analytics (decision 0115)
// ---------------------------------------------------------------------------

/**
 * Forward volatility between `nearTime` and `farTime` from variance additivity:
 * `sqrt((farVol^2 * farTime - nearVol^2 * nearTime) / (farTime - nearTime))`.
 * Returns `NULL` when `farTime <= nearTime` or calendar variance is negative.
 */
export const forwardVol: (opts: ForwardVolOptions) => QfFloatExpr = takes(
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
export const eventVol: (opts: EventVolOptions) => EventVolResult = takes(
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
export const cleanVol: (opts: CleanVolOptions) => QfFloatExpr = takes(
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
 * Term-structure-normalized weighted vega: `vega * sqrt((fulcrumDays / annualize) / time)`.
 * Normalizes vega exposures across maturities to a common fulcrum tenor (default 30d / 365).
 */
export const weightedVega: (opts: WeightedVegaOptions) => QfFloatExpr = takes(
  "qf.weightedVega",
  "1 vega time fulcrumDays annualize",
  (opts: WeightedVegaOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.weightedVega() takes an options record.");
    const vega = asFloatExpr(opts.vega, "vega");
    const T = asFloatExpr(opts.time, "time");
    const fulcrumDays = opts.fulcrumDays ?? 30;
    if (typeof fulcrumDays !== "number" || !Number.isFinite(fulcrumDays) || fulcrumDays <= 0) {
      fail("E-TYPE", `qf.weightedVega({ fulcrumDays }) must be a positive finite number, got ${String(fulcrumDays)}.`);
    }
    const annualize = opts.annualize ?? 365;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.weightedVega({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const fulcrumT = fulcrumDays / annualize;
    return when([[T.gt(0), vega.mul(lit(fulcrumT, t.Float64).div(T).sqrt())]], null) as unknown as QfFloatExpr;
  },
);

/**
 * ATM straddle price approximation: `sqrt(2 / pi) * spot * vol * sqrt(time)` (~`0.7979 * S * sigma * sqrt(T)`).
 */
export const straddleApprox: (opts: StraddleApproxOptions) => QfFloatExpr = takes(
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
export const impliedDailyMove: (opts: ImpliedDailyMoveOptions) => ImpliedDailyMoveResult = takes(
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
export const normalizedSkew: (opts: NormalizedSkewOptions) => NormalizedSkewResult = takes(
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
export const vrp: (opts: VrpOptions) => VrpResult = takes(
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
export const optionPnlDecomp: (opts: OptionPnlDecompOptions) => OptionPnlDecompResult = takes(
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
export const volRegime: <
  S extends Schema,
  const K extends NumericKey<S>,
  const Prefix extends string = "",
>(
  opts: VolRegimeOptions<S, K, Prefix>,
) => FrameFn<S, VolRegimeSchema<S, Prefix>> = takes(
  "qf.volRegime",
  "1 price on by orderBy rows step minPeriods annualize prefix",
  <
    S extends Schema,
    const K extends NumericKey<S>,
    const Prefix extends string = "",
  >(opts: VolRegimeOptions<S, K, Prefix>): FrameFn<S, VolRegimeSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.volRegime() takes an options record.");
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
    const prefix = opts.prefix ?? "";
    const rvDailyName = ident(`${prefix}rv_daily`);
    const rvSlowName = ident(`${prefix}rv_slow`);
    const trName = ident(`${prefix}trend_ratio`);
    const vrName = ident(`${prefix}variance_ratio`);
    const vcrName = ident(`${prefix}vcr`);

    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const orderSpec = opts.orderBy ?? (opts.on ? [asc(ident(opts.on as string))] : undefined);

    const sR1 = "__qf_vr_r1";
    const sRk = "__qf_vr_rk";
    const sR1Sq = "__qf_vr_r1sq";
    const sRkSq = "__qf_vr_rksq";
    const sMean1 = "__qf_vr_m1";
    const sMeanK = "__qf_vr_mk";
    const sMax1 = "__qf_vr_max1";
    const sSum1 = "__qf_vr_sum1";

    return ((frame: Frame<S>) => {
      requireCol(frame, priceCol, { numeric: true, caller: "qf.volRegime", label: "price" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.volRegime", label: "by" });
      if (opts.on !== undefined) requireCol(frame, opts.on as string, { caller: "qf.volRegime", label: "on" });
      const u = frame.untyped();
      const shiftOpts = {
        ...(byList ? { by: byList } : {}),
        ...(orderSpec ? { orderBy: orderSpec } : {}),
      };
      const rollOpts = {
        rows,
        ...(byList ? { by: byList } : {}),
        ...(orderSpec ? { orderBy: orderSpec } : {}),
        ...(opts.minPeriods !== undefined ? { minPeriods: opts.minPeriods } : {}),
      };

      return u
        .assign((r) => {
          const px = r[priceCol]!.cast(t.Float64).nanToNull();
          const p1 = px.shift(1, shiftOpts);
          const pk = px.shift(step, shiftOpts);
          return {
            [sR1]: when([[p1.notNull().and(p1.gt(0)).and(px.notNull()).and(px.gt(0)), px.div(p1).ln()]], null),
            [sRk]: when([[pk.notNull().and(pk.gt(0)).and(px.notNull()).and(px.gt(0)), px.div(pk).ln()]], null),
          };
        })
        .untyped()
        .assign((r) => {
          const r1 = r[sR1]!.cast(t.Float64);
          const rk = r[sRk]!.cast(t.Float64);
          return {
            [sR1Sq]: r1.mul(r1),
            [sRkSq]: rk.mul(rk),
          };
        })
        .untyped()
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
        .untyped()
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
        .untyped()
        .assign((r) => {
          const rvD = r[rvDailyName]!.cast(t.Float64);
          const rvS = r[rvSlowName]!.cast(t.Float64);
          return {
            [trName]: when([[rvD.notNull().and(rvD.gt(0)).and(rvS.notNull()), rvS.div(rvD)]], null),
          };
        })
        .untyped()
        .assign((r) => {
          const tr = r[trName]!.cast(t.Float64);
          return {
            [vrName]: when([[tr.notNull(), tr.mul(tr)]], null),
          };
        })
        .untyped()
        .drop(
          sR1 as never,
          sRk as never,
          sR1Sq as never,
          sRkSq as never,
          sMean1 as never,
          sMeanK as never,
          sMax1 as never,
          sSum1 as never,
        )
        .typed<VolRegimeSchema<S, Prefix>>();
    }) as FrameFn<S, VolRegimeSchema<S, Prefix>>;
  },
);

/**
 * Causal trailing Parkinson (1980) high-low range volatility estimator:
 * `sqrt((annualize / (4 * ln(2))) * mean(ln(high / low)^2))`.
 * Certified causal by `checkCausal()`.
 */
export const parkinsonVol: <
  S extends Schema,
  const H extends NumericKey<S>,
  const L extends NumericKey<S>,
  const As extends string = "parkinson_vol",
>(
  opts: ParkinsonVolOptions<S, H, L, As>,
) => FrameFn<S, ParkinsonVolSchema<S, As>> = takes(
  "qf.parkinsonVol",
  "1 high low on by orderBy window rows minPeriods annualize as",
  <
    S extends Schema,
    const H extends NumericKey<S>,
    const L extends NumericKey<S>,
    const As extends string = "parkinson_vol",
  >(
    opts: ParkinsonVolOptions<S, H, L, As>,
  ): FrameFn<S, ParkinsonVolSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.parkinsonVol() takes an options record.");
    const highCol = ident(opts.high);
    const lowCol = ident(opts.low);
    const outCol = ident(opts.as ?? "parkinson_vol");
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `qf.parkinsonVol({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const orderSpec = opts.orderBy ?? (opts.on ? [asc(ident(opts.on as string))] : undefined);

    const sHl = "__qf_pk_hl";
    const sHlSq = "__qf_pk_hlsq";
    const sMean = "__qf_pk_mean";

    return ((frame: Frame<S>) => {
      requireCol(frame, highCol, { numeric: true, caller: "qf.parkinsonVol", label: "high" });
      requireCol(frame, lowCol, { numeric: true, caller: "qf.parkinsonVol", label: "low" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.parkinsonVol", label: "by" });
      if (opts.on !== undefined) requireCol(frame, opts.on as string, { caller: "qf.parkinsonVol", label: "on" });
      const u = frame.untyped();
      const rollOpts =
        opts.window !== undefined
          ? {
              window: opts.window,
              ...(opts.on ? { on: ident(opts.on as string) } : {}),
              ...(byList ? { by: byList } : {}),
              ...(opts.minPeriods !== undefined ? { minPeriods: opts.minPeriods } : {}),
            }
          : {
              rows: opts.rows ?? 20,
              ...(byList ? { by: byList } : {}),
              ...(orderSpec ? { orderBy: orderSpec } : {}),
              ...(opts.minPeriods !== undefined ? { minPeriods: opts.minPeriods } : {}),
            };

      return u
        .assign((r) => {
          const h = r[highCol]!.cast(t.Float64).nanToNull();
          const l = r[lowCol]!.cast(t.Float64).nanToNull();
          return {
            [sHl]: when([[h.notNull().and(l.notNull()).and(h.gt(0)).and(l.gt(0)).and(h.ge(l)), h.div(l).ln()]], null),
          };
        })
        .untyped()
        .assign((r) => {
          const hl = r[sHl]!.cast(t.Float64);
          return { [sHlSq]: hl.mul(hl) };
        })
        .untyped()
        .assign((r) => ({
          [sMean]: r[sHlSq]!.cast(t.Float64).mean().roll(rollOpts as never),
        }))
        .untyped()
        .assign((r) => {
          const m = r[sMean]!.cast(t.Float64);
          return {
            [outCol]: when([[m.notNull().and(m.ge(0)), m.mul(annualize / PARKINSON_DENOM).sqrt()]], null),
          };
        })
        .untyped()
        .drop(sHl as never, sHlSq as never, sMean as never)
        .typed<ParkinsonVolSchema<S, As>>();
    }) as FrameFn<S, ParkinsonVolSchema<S, As>>;
  },
);

/**
 * Volatility / variance drag (`0.5 * vol^2`) and continuous-time geometric compound return (`meanReturn - 0.5 * vol^2`).
 */
export const volDrag: (opts: VolDragOptions) => VolDragResult = takes(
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
export const kellyFraction: (opts: KellyOptions) => KellyResult = takes(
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

// ---------------------------------------------------------------------------
// 6. Fixed Income & Yield Curve (spec/financial-packs.md §3.1, decision 0124)
// ---------------------------------------------------------------------------

function colOrConst(r: Readonly<Record<string, unknown>>, spec: string | number, label: string): QfFloatExpr {
  return asFloatExpr(typeof spec === "number" ? spec : (r[ident(spec)] as QfNumInput), label);
}

function orderTimeCol(orderBy: OrderSpec | undefined, on: string | undefined, label: string): string {
  if (on !== undefined) return ident(on);
  if (orderBy !== undefined) {
    const first = Array.isArray(orderBy) ? orderBy[0] : orderBy;
    if (typeof first === "string") return ident(first);
    if (first && typeof first === "object" && "by" in first && typeof (first as { by: unknown }).by === "string") {
      return ident((first as { by: string }).by);
    }
  }
  return fail("E-TYPE", `${label} requires \`on\` or a column-named \`orderBy\` to identify the cross-sectional time column.`);
}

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
export const bondPrice: (opts: BondPriceOptions) => QfFloatExpr = takes(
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
export const bondMetrics: (opts: BondPriceOptions) => BondMetrics = takes(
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

interface FixedBondSolveConfig {
  readonly caller: string;
  readonly price: string | number;
  readonly couponRate: string | number;
  readonly maturity: string | number;
  readonly face?: string | number | undefined;
  readonly frequency?: string | number | undefined;
  readonly zeroRate?: string | number | undefined;
  readonly as: string;
  readonly initial?: number | undefined;
  readonly min: number;
  readonly max: number;
  readonly iterations: number;
  readonly tolerance: number;
  readonly nullOnNonConverged: boolean;
}

/**
 * Shared staged Newton-Raphson solver for fixed-coupon `bondYtm` and fixed-coupon `zSpread`:
 * precomputes loop-invariant `F`, `m`, `N = m*T`, `C = c*F/m`, zero-yield price/slope, and `target`
 * once before the loop, then stages `r`, `v = 1 + r`, `d = v^(-N)` (exactly ONE `pow()` per iteration),
 * `g`, and `h1` before computing `f` and `df`. Cuts `pow()` calls and SQL size by >70% vs naive unrolling.
 */
function solveFixedBondYield<S extends Schema = DynamicSchema, Out extends Schema = DynamicSchema>(
  cfg: FixedBondSolveConfig,
): FrameFn<S, Out> {
  if (!Number.isSafeInteger(cfg.iterations) || cfg.iterations < 1 || cfg.iterations > 16) {
    fail("E-TYPE", `${cfg.caller}({ iterations }) must be an integer between 1 and 16, got ${String(cfg.iterations)}.`);
  }
  if (typeof cfg.tolerance !== "number" || !Number.isFinite(cfg.tolerance) || cfg.tolerance <= 0) {
    fail("E-TYPE", `${cfg.caller}({ tolerance }) must be a positive finite number, got ${String(cfg.tolerance)}.`);
  }
  if (typeof cfg.nullOnNonConverged !== "boolean") {
    fail("E-TYPE", `${cfg.caller}({ nullOnNonConverged }) must be a boolean, got ${typeof cfg.nullOnNonConverged}.`);
  }
  const minDeriv = 1e-12;
  const outName = ident(cfg.as);
  const residualName = `${outName}_residual`;
  const convergedName = `${outName}_converged`;
  const hasZ0 = cfg.zeroRate !== undefined;
  const fCol = (r: Readonly<Record<string, unknown>>, name: string): QfFloatExpr => r[name] as QfFloatExpr;

  const sF = "__qf_by_f";
  const sM = "__qf_by_m";
  const sN = "__qf_by_n";
  const sC = "__qf_by_c";
  const sOk = "__qf_by_ok";
  const sZ0 = "__qf_by_z0";
  const sLo = "__qf_by_lo";
  const sHi = "__qf_by_hi";
  const sZeroP = "__qf_by_zp";
  const sZeroDp = "__qf_by_zdp";
  const sMkt = "__qf_by_mkt";
  const sX = "__qf_by_x";
  const sD = "__qf_by_d";
  const sFx = "__qf_by_fx";
  const sDfx = "__qf_by_dfx";

  return ((frame: Frame<S>) => {
    requireColOrConst(frame, cfg.price, { numeric: true, caller: cfg.caller, label: "price" });
    requireColOrConst(frame, cfg.couponRate, { numeric: true, caller: cfg.caller, label: "couponRate" });
    requireColOrConst(frame, cfg.maturity, { numeric: true, caller: cfg.caller, label: "maturity" });
    if (cfg.zeroRate !== undefined) requireColOrConst(frame, cfg.zeroRate, { numeric: true, caller: cfg.caller, label: "zeroRate" });
    if (cfg.face !== undefined) requireColOrConst(frame, cfg.face, { numeric: true, caller: cfg.caller, label: "face" });
    if (cfg.frequency !== undefined) requireColOrConst(frame, cfg.frequency, { numeric: true, caller: cfg.caller, label: "frequency" });

    let cur: Frame<DynamicSchema> = frame.untyped();

    // Stage 0: precompute all loop-invariant bond parameters once per row and iterate directly
    // in periodic rate r = (z0 + x) / m so each iteration needs 1 pow() and zero / m scaling.
    const priceColName = typeof cfg.price === "string" ? ident(cfg.price) : undefined;
    const getMkt = (rec: Readonly<Record<string, unknown>>): QfFloatExpr =>
      priceColName !== undefined ? (rec[priceColName] as QfFloatExpr) : fCol(rec, sMkt);
    const faceConst = typeof cfg.face === "number" ? cfg.face : cfg.face === undefined ? 100 : undefined;
    const freqConst = typeof cfg.frequency === "number" ? cfg.frequency : cfg.frequency === undefined ? 2 : undefined;
    const z0Const = typeof cfg.zeroRate === "number" ? cfg.zeroRate : !hasZ0 ? 0 : undefined;
    const constBounds = freqConst !== undefined && freqConst > 0 && z0Const !== undefined;
    const loConst = constBounds ? (z0Const + cfg.min) / freqConst : undefined;
    const hiConst = constBounds ? (z0Const + cfg.max) / freqConst : undefined;
    const initRConst =
      constBounds && typeof cfg.initial === "number"
        ? Math.min(hiConst!, Math.max(loConst!, (z0Const + cfg.initial) / freqConst))
        : undefined;
    const getF = (rec: Readonly<Record<string, unknown>>): QfFloatExpr =>
      faceConst !== undefined ? (lit(faceConst > 0 ? faceConst : 100, t.Float64) as unknown as QfFloatExpr) : fCol(rec, sF);
    const getM = (rec: Readonly<Record<string, unknown>>): QfFloatExpr =>
      freqConst !== undefined ? (lit(freqConst > 0 ? freqConst : 2, t.Float64) as unknown as QfFloatExpr) : fCol(rec, sM);
    const getLo = (rec: Readonly<Record<string, unknown>>): QfFloatExpr =>
      loConst !== undefined ? (lit(loConst, t.Float64) as unknown as QfFloatExpr) : fCol(rec, sLo);
    const getHi = (rec: Readonly<Record<string, unknown>>): QfFloatExpr =>
      hiConst !== undefined ? (lit(hiConst, t.Float64) as unknown as QfFloatExpr) : fCol(rec, sHi);

    cur = cur
      .assign((r) => {
        const rec = r as unknown as Readonly<Record<string, unknown>>;
        const P = colOrConst(rec, cfg.price, "price");
        const c = colOrConst(rec, cfg.couponRate, "couponRate");
        const T = colOrConst(rec, cfg.maturity, "maturity");
        const F = cfg.face !== undefined ? colOrConst(rec, cfg.face, "face") : (lit(100, t.Float64) as unknown as QfFloatExpr);
        const m = cfg.frequency !== undefined ? colOrConst(rec, cfg.frequency, "frequency") : (lit(2, t.Float64) as unknown as QfFloatExpr);
        const z0 = hasZ0 ? colOrConst(rec, cfg.zeroRate!, "zeroRate") : (lit(0, t.Float64) as unknown as QfFloatExpr);
        const safeT = when([[T.gt(0), T]], lit(1, t.Float64)) as unknown as QfFloatExpr;
        const safeF = faceConst !== undefined ? (lit(faceConst > 0 ? faceConst : 100, t.Float64) as unknown as QfFloatExpr) : (when([[F.gt(0), F]], lit(100, t.Float64)) as unknown as QfFloatExpr);
        const safeM = freqConst !== undefined ? (lit(freqConst > 0 ? freqConst : 2, t.Float64) as unknown as QfFloatExpr) : (when([[m.gt(0), m]], lit(2, t.Float64)) as unknown as QfFloatExpr);
        const N = safeM.mul(safeT) as unknown as QfFloatExpr;
        const C = c.mul(safeF).div(safeM) as unknown as QfFloatExpr;
        const avgPx = safeF.add(P).mul(0.5) as unknown as QfFloatExpr;
        const ytmApprox = c.mul(safeF).add(safeF.sub(P).div(safeT)).div(avgPx) as unknown as QfFloatExpr;
        const rawInitR =
          initRConst !== undefined
            ? (lit(initRConst, t.Float64) as unknown as QfFloatExpr)
            : cfg.initial !== undefined
              ? (hasZ0 ? z0.add(asFloatExpr(cfg.initial, "initial")).div(safeM) : asFloatExpr(cfg.initial, "initial").div(safeM)) as unknown as QfFloatExpr
              : (when([[T.gt(0).and(avgPx.gt(0)), ytmApprox]], hasZ0 ? z0.add(0.01) : c).div(safeM) as unknown as QfFloatExpr);
        const okNum = when([[T.gt(0).and(F.gt(0)).and(m.gt(0)), lit(1, t.Float64)]], lit(0, t.Float64));
        return {
          ...(faceConst === undefined ? { [sF]: safeF } : {}),
          ...(freqConst === undefined ? { [sM]: safeM } : {}),
          [sN]: N,
          [sC]: C,
          [sOk]: okNum,
          [sZeroP]: safeF.mul(c.mul(safeT).add(1)).sub(P),
          [sZeroDp]: N.mul(C.mul(N.add(1).mul(0.5)).add(safeF)).neg(),
          ...(priceColName === undefined ? { [sMkt]: P } : {}),
          ...(hasZ0 && z0Const === undefined ? { [sZ0]: z0 } : {}),
          ...(!constBounds ? { [sLo]: (hasZ0 ? z0.add(cfg.min) : lit(cfg.min, t.Float64)).div(safeM), [sHi]: (hasZ0 ? z0.add(cfg.max) : lit(cfg.max, t.Float64)).div(safeM) } : {}),
          [sX]: rawInitR,
        };
      })
      .untyped();

    if (initRConst === undefined) {
      cur = cur
        .assign((r) => {
          const rec = r as unknown as Readonly<Record<string, unknown>>;
          const x = fCol(rec, sX);
          const lo = getLo(rec);
          const hi = getHi(rec);
          return {
            [sX]: when(
              [
                [x.lt(lo), lo],
                [x.gt(hi), hi],
              ],
              x,
            ),
          };
        })
        .untyped();
    }

    const evalD = (c: Frame<DynamicSchema>): Frame<DynamicSchema> =>
      c
        .assign((r) => {
          const rec = r as unknown as Readonly<Record<string, unknown>>;
          const perR = fCol(rec, sX);
          const N = fCol(rec, sN);
          const v = perR.add(1) as unknown as QfFloatExpr;
          const safeV = when([[v.gt(1e-12), v]], lit(1, t.Float64)) as unknown as QfFloatExpr;
          return {
            [sD]: safeV.pow(N.neg()),
          };
        })
        .untyped();

    for (let i = 0; i < cfg.iterations; i++) {
      cur = evalD(cur)
        .assign((r) => {
          const rec = r as unknown as Readonly<Record<string, unknown>>;
          const F = getF(rec);
          const N = fCol(rec, sN);
          const C = fCol(rec, sC);
          const zeroFx = fCol(rec, sZeroP);
          const zeroDp = fCol(rec, sZeroDp);
          const mkt = getMkt(rec);
          const perR = fCol(rec, sX);
          const d = fCol(rec, sD);
          const v = perR.add(1) as unknown as QfFloatExpr;
          const nearZero = perR.abs().lt(1e-10);
          const g = lit(1, t.Float64).sub(d).div(perR) as unknown as QfFloatExpr;
          const posH1 = N.mul(d).div(v) as unknown as QfFloatExpr;
          const g1 = posH1.sub(g).div(perR) as unknown as QfFloatExpr;
          return {
            [sFx]: when([[nearZero, zeroFx]], C.mul(g).add(F.mul(d)).sub(mkt)),
            [sDfx]: when([[nearZero, zeroDp]], C.mul(g1).sub(F.mul(posH1))),
          };
        })
        .untyped()
        .assign((r) => {
          const rec = r as unknown as Readonly<Record<string, unknown>>;
          const perR = fCol(rec, sX);
          const fx = fCol(rec, sFx);
          const dfx = fCol(rec, sDfx);
          const lo = getLo(rec);
          const hi = getHi(rec);
          const cand = perR.sub(fx.div(dfx)) as unknown as QfFloatExpr;
          return {
            [sX]: when(
              [[fx.abs().le(cfg.tolerance).or(dfx.abs().le(minDeriv)), perR]],
              when(
                [
                  [cand.lt(lo), lo],
                  [cand.gt(hi), hi],
                ],
                cand,
              ),
            ),
          };
        })
        .untyped();
    }

    // Final residual evaluation (1 pow() call) with domain validity guard via Float64 flag.
    cur = evalD(cur)
      .assign((r) => {
        const rec = r as unknown as Readonly<Record<string, unknown>>;
        const F = getF(rec);
        const C = fCol(rec, sC);
        const zeroFx = fCol(rec, sZeroP);
        const mkt = getMkt(rec);
        const perR = fCol(rec, sX);
        const d = fCol(rec, sD);
        const nearZero = perR.abs().lt(1e-10);
        const regP = C.mul(lit(1, t.Float64).sub(d).div(perR)).add(F.mul(d)) as unknown as QfFloatExpr;
        const rawFx = when([[nearZero, zeroFx]], regP.sub(mkt));
        const okV = when([[perR.add(1).gt(0), fCol(rec, sOk)]], lit(0, t.Float64));
        return {
          [sFx]: rawFx,
          [sOk]: okV,
        };
      })
      .untyped()
      .assign((r) => {
        const rec = r as unknown as Readonly<Record<string, unknown>>;
        const y = fCol(rec, sX).mul(getM(rec)) as unknown as QfFloatExpr;
        const outVal = hasZ0
          ? (z0Const !== undefined ? y.sub(z0Const) : y.sub(fCol(rec, sZ0))) as unknown as QfFloatExpr
          : y;
        const residual = fCol(rec, sFx);
        const ok = fCol(rec, sOk).gt(0.5);
        const conv = ok.and(residual.abs().le(cfg.tolerance));
        return {
          [outName]: cfg.nullOnNonConverged ? when([[conv, outVal]], null) : when([[ok, outVal]], null),
          [residualName]: when([[ok, residual]], null),
          [convergedName]: conv,
        };
      })
      .untyped();

    const dropCols = [sN, sC, sOk, sZeroP, sZeroDp, sX, sD, sFx, sDfx];
    if (faceConst === undefined) dropCols.push(sF);
    if (freqConst === undefined) dropCols.push(sM);
    if (priceColName === undefined) dropCols.push(sMkt);
    if (hasZ0 && z0Const === undefined) dropCols.push(sZ0);
    if (!constBounds) dropCols.push(sLo, sHi);
    return cur.drop(...(dropCols as never[])).typed<Out>();
  }) as FrameFn<S, Out>;
}

/**
 * Solve fixed-coupon bond Yield-to-Maturity (YTM) per row via staged safeguarded Newton-Raphson,
 * precomputing loop-invariant bond parameters once and evaluating `d = (1 + y/m)^(-N)` once per iteration.
 * Emits `<as>`, `<as>_residual`, and `<as>_converged` (default `as: "ytm"`, `iterations: 8`, bracket `[-0.99, 5.0]`, `nullOnNonConverged: true`).
 */
export const bondYtm: <
  S extends Schema = DynamicSchema,
  const As extends string = "ytm",
>(
  opts: BondYtmOptions<As>,
) => FrameFn<S, BondYtmSchema<S, As>> = takes(
  "qf.bondYtm",
  "1 price couponRate maturity face frequency as initial min max iterations tolerance nullOnNonConverged",
  <
    S extends Schema = DynamicSchema,
    const As extends string = "ytm",
  >(opts: BondYtmOptions<As>): FrameFn<S, BondYtmSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.bondYtm() takes an options record.");
    return solveFixedBondYield<S, BondYtmSchema<S, As>>({
      caller: "qf.bondYtm",
      price: opts.price,
      couponRate: opts.couponRate,
      maturity: opts.maturity,
      face: opts.face,
      frequency: opts.frequency,
      as: opts.as ?? "ytm",
      initial: opts.initial,
      min: opts.min ?? -0.99,
      max: opts.max ?? 5.0,
      iterations: opts.iterations ?? 8,
      tolerance: opts.tolerance ?? 1e-8,
      nullOnNonConverged: opts.nullOnNonConverged ?? true,
    });
  },
);

/**
 * Implied forward interest rate between tenors `nearTime < farTime` from zero rates `nearRate` and `farRate`.
 * Supports `"continuous"` (default, alias `"linear"`) and `"annual"` (alias `"compound"`) compounding;
 * returns `NULL` when `farTime <= nearTime`, `nearTime < 0`, or (under `"annual"`/`"compound"`) `1 + rate <= 0`.
 */
export const forwardRate: (opts: ForwardRateOptions) => QfFloatExpr = takes(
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
export const yieldButterfly: (opts: CurveButterflyOptions) => CurveButterflyResult = takes(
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
 * Alias for `yieldButterfly()` retained for backward compatibility: computes yield-curve `{ slope, butterfly }`
 * defaulting to rates-desk `convention: "belly"` (`2 * belly - (short + long)`), or `convention: "wings"` (`short - 2 * belly + long`).
 */
export const curveButterfly: (opts: CurveButterflyOptions) => CurveButterflyResult = yieldButterfly;

/**
 * Single-horizon fixed-income carry & rolldown return decomposition assuming an unchanged yield curve over `dt`:
 * `carry = (yield - financingRate) * dt`, `rolldown = -modifiedDuration * (rolledYield - yield)`, `total = carry + rolldown`.
 */
export const carryRolldown: (opts: CarryRolldownOptions) => CarryRolldownResult = takes(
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

// ---------------------------------------------------------------------------
// 7. Credit Risk (spec/financial-packs.md §3.2, decision 0124)
// ---------------------------------------------------------------------------

/**
 * Credit triangle approximation from spread `s`, recovery rate `R` (default `0.4`), and horizon `T` (default `1`):
 * `lgd = 1 - R`, `hazardRate = s / (1 - R)`, `survivalProb = exp(-hazardRate * T)`,
 * `riskNeutralPd = 1 - survivalProb` (with backward-compatible alias `defaultProb` pointing to the same risk-neutral PD).
 * Returns `NULL` when `recovery < 0 || recovery >= 1 || spread < 0 || horizon < 0`.
 */
export const creditTriangle: (opts: CreditTriangleOptions) => CreditTriangleResult = takes(
  "qf.creditTriangle",
  "1 spread recovery horizon",
  (opts: CreditTriangleOptions): CreditTriangleResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.creditTriangle() takes an options record.");
    const s = asFloatExpr(opts.spread, "spread");
    const R = opts.recovery !== undefined ? asFloatExpr(opts.recovery, "recovery") : (lit(0.4, t.Float64) as unknown as QfFloatExpr);
    const T = opts.horizon !== undefined ? asFloatExpr(opts.horizon, "horizon") : (lit(1, t.Float64) as unknown as QfFloatExpr);

    const valid = R.ge(0).and(R.lt(1)).and(s.ge(0)).and(T.ge(0));
    const lgdInner = lit(1, t.Float64).sub(R) as unknown as QfFloatExpr;
    const safeLgd = when([[lgdInner.gt(0), lgdInner]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const lambdaInner = s.div(safeLgd) as unknown as QfFloatExpr;
    const survInner = lambdaInner.mul(T).neg().exp() as unknown as QfFloatExpr;

    const lgd = when([[valid, lgdInner]], null) as unknown as QfFloatExpr;
    const hazardRate = when([[valid, lambdaInner]], null) as unknown as QfFloatExpr;
    const survivalProb = when([[valid, survInner]], null) as unknown as QfFloatExpr;
    const riskNeutralPd = when([[valid, lit(1, t.Float64).sub(survInner)]], null) as unknown as QfFloatExpr;
    return Object.freeze({ lgd, hazardRate, survivalProb, riskNeutralPd, defaultProb: riskNeutralPd });
  },
);

/** Cash-bond vs. CDS basis: `cdsSpread - bondSpread`. */
export const cdsBasis: (opts: CdsBasisOptions) => QfFloatExpr = takes(
  "qf.cdsBasis",
  "1 cdsSpread bondSpread",
  (opts: CdsBasisOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.cdsBasis() takes an options record.");
    return asFloatExpr(opts.cdsSpread, "cdsSpread").sub(asFloatExpr(opts.bondSpread, "bondSpread")) as unknown as QfFloatExpr;
  },
);

/** Ben Dor et al. (2007) Duration Times Spread: `spreadDuration * spread`. */
export const dts: (opts: DtsOptions) => QfFloatExpr = takes(
  "qf.dts",
  "1 spreadDuration spread",
  (opts: DtsOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.dts() takes an options record.");
    return asFloatExpr(opts.spreadDuration, "spreadDuration").mul(asFloatExpr(opts.spread, "spread")) as unknown as QfFloatExpr;
  },
);

type QfIntArrExpr = Expr<TArray<TInt<64, true>, false>, false>;
type QfFloatArrExpr = Expr<TArray<TFloat, boolean>, false>;
const asIntArr = (col: unknown): QfIntArrExpr => col as QfIntArrExpr;
const asFloatArr = (col: unknown): QfFloatArrExpr => col as QfFloatArrExpr;

/**
 * Solve constant Z-spread `z` added to a zero rate (for a fixed-coupon bond) or an explicit cash-flow schedule
 * via staged safeguarded Newton-Raphson, emitting `<as>`, `<as>_residual`, and `<as>_converged`
 * (default `as: "z_spread"`, `iterations: 8`, `nullOnNonConverged: true`).
 *
 * Cash-flow schedules lower via precomputed loop-invariant arrays and `arr.map`/`arr.at`/`arr.sum`,
 * keeping AST and SQL size strictly O(iterations) independent of cash-flow count (decision 0128).
 */
export const zSpread: <
  S extends Schema = DynamicSchema,
  const As extends string = "z_spread",
>(
  opts: ZSpreadOptions<As>,
) => FrameFn<S, ZSpreadSchema<S, As>> = takes(
  "qf.zSpread",
  "1 price as initial min max iterations tolerance nullOnNonConverged couponRate maturity zeroRate face frequency cashFlows compounding",
  <
    S extends Schema = DynamicSchema,
    const As extends string = "z_spread",
  >(opts: ZSpreadOptions<As>): FrameFn<S, ZSpreadSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.zSpread() takes an options record.");
    const minSpread = opts.min ?? -0.5;
    const maxSpread = opts.max ?? 5.0;
    const iterations = opts.iterations ?? 8;
    const tolerance = opts.tolerance ?? 1e-8;
    const asName = opts.as ?? "z_spread";
    const nullOnNonConverged = opts.nullOnNonConverged ?? true;

    if ("cashFlows" in opts && opts.cashFlows !== undefined) {
      const flows = opts.cashFlows;
      if (!Array.isArray(flows) || flows.length === 0) {
        fail("E-TYPE", "qf.zSpread({ cashFlows }) requires a non-empty array of { time, cashFlow, zeroRate } entries.");
      }
      if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 16) {
        fail("E-TYPE", `qf.zSpread({ iterations }) must be an integer between 1 and 16, got ${String(iterations)}.`);
      }
      if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance <= 0) {
        fail("E-TYPE", `qf.zSpread({ tolerance }) must be a positive finite number, got ${String(tolerance)}.`);
      }
      if (typeof nullOnNonConverged !== "boolean") {
        fail("E-TYPE", `qf.zSpread({ nullOnNonConverged }) must be a boolean, got ${typeof nullOnNonConverged}.`);
      }
      const compounding = opts.compounding ?? "continuous";
      if (compounding !== "continuous" && compounding !== "periodic") {
        fail("E-TYPE", `qf.zSpread({ compounding }) must be "continuous" or "periodic", got ${JSON.stringify(compounding)}.`);
      }
      const freq = opts.frequency ?? 2;
      if (typeof freq !== "number" || !Number.isFinite(freq) || freq <= 0) {
        fail("E-TYPE", `qf.zSpread({ frequency }) must be a positive finite number, got ${String(freq)}.`);
      }
      const initSpread = opts.initial ?? 0.01;
      const minDeriv = 1e-12;
      const outName = ident(asName);
      const residualName = `${outName}_residual`;
      const convergedName = `${outName}_converged`;

      for (let i = 0; i < flows.length; i++) {
        given(flows[i], `qf.zSpread({ cashFlows[${i}] })`, "time", "cashFlow", "zeroRate");
      }
      const timeSpecs = flows.map((cf) => cf.time);
      const cfSpecs = flows.map((cf) => cf.cashFlow);
      const rateSpecs = flows.map((cf) => cf.zeroRate);
      const allConst =
        timeSpecs.every((v): v is number => typeof v === "number") &&
        cfSpecs.every((v): v is number => typeof v === "number") &&
        rateSpecs.every((v): v is number => typeof v === "number");
      for (let i = 0; i < flows.length; i++) {
        const cf = flows[i]!;
        if (typeof cf.time === "number" && !Number.isFinite(cf.time)) fail("E-TYPE", `cashFlows[${i}].time must be finite.`);
        if (typeof cf.cashFlow === "number" && !Number.isFinite(cf.cashFlow)) fail("E-TYPE", `cashFlows[${i}].cashFlow must be finite.`);
        if (typeof cf.zeroRate === "number" && !Number.isFinite(cf.zeroRate)) fail("E-TYPE", `cashFlows[${i}].zeroRate must be finite.`);
      }
      const indices = Array.from({ length: flows.length }, (_, i) => i + 1);

      const buildFloatArr = (
        rec: Readonly<Record<string, unknown>>,
        idxExpr: QfIntArrExpr,
        specs: readonly (string | number)[],
        label: string,
      ): QfFloatArrExpr => {
        if (specs.every((v): v is number => typeof v === "number")) {
          return lit(specs, t.Array(t.Float64)) as unknown as QfFloatArrExpr;
        }
        const first = specs[0]!;
        if (typeof first === "string" && specs.every((v) => v === first)) {
          const c = colOrConst(rec, first, `${label}[0]`);
          return idxExpr.arr.map(() => c) as unknown as QfFloatArrExpr;
        }
        if (specs.length === 1) {
          const c = colOrConst(rec, first, `${label}[0]`);
          return idxExpr.arr.map(() => c) as unknown as QfFloatArrExpr;
        }
        return idxExpr.arr.map((i) =>
          when(
            specs.slice(0, -1).map((sp, k) => [i.eq(k + 1), colOrConst(rec, sp, `${label}[${k}]`)] as const),
            colOrConst(rec, specs[specs.length - 1]!, `${label}[${specs.length - 1}]`),
          ),
        ) as unknown as QfFloatArrExpr;
      };

      const sIdx = "__qf_zs_idx";
      const sT = "__qf_zs_t";
      const sW = "__qf_zs_w";
      const sCf = "__qf_zs_cf";
      const sR = "__qf_zs_r";
      const sNPer = "__qf_zs_np";
      const sMkt = "__qf_zs_mkt";
      const sZ = "__qf_zs_z";
      const sPv = "__qf_zs_pv";
      const sFx = "__qf_zs_fx";
      const sDfx = "__qf_zs_dfx";
      const fCol = (r: Readonly<Record<string, unknown>>, name: string): QfFloatExpr => r[name] as QfFloatExpr;
      const lo = lit(minSpread, t.Float64) as unknown as QfFloatExpr;
      const hi = lit(maxSpread, t.Float64) as unknown as QfFloatExpr;
      const initConst =
        typeof initSpread === "number" ? Math.min(maxSpread, Math.max(minSpread, initSpread)) : undefined;
      const priceColName = typeof opts.price === "string" ? ident(opts.price) : undefined;
      const getMkt = (rec: Readonly<Record<string, unknown>>): QfFloatExpr =>
        priceColName !== undefined ? (rec[priceColName] as QfFloatExpr) : fCol(rec, sMkt);
      const idxLit = lit(indices, t.Array(t.Int64)) as unknown as QfIntArrExpr;

      return ((frame: Frame<S>) => {
        requireColOrConst(frame, opts.price, { numeric: true, caller: "qf.zSpread", label: "price" });
        for (let i = 0; i < flows.length; i++) {
          const cf = flows[i]!;
          requireColOrConst(frame, cf.time, { numeric: true, caller: "qf.zSpread", label: `cashFlows[${i}].time` });
          requireColOrConst(frame, cf.cashFlow, { numeric: true, caller: "qf.zSpread", label: `cashFlows[${i}].cashFlow` });
          requireColOrConst(frame, cf.zeroRate, { numeric: true, caller: "qf.zSpread", label: `cashFlows[${i}].zeroRate` });
        }

        let cur: Frame<DynamicSchema> = frame.untyped();
        const initZExpr =
          initConst !== undefined
            ? (lit(initConst, t.Float64) as unknown as QfFloatExpr)
            : clampExpr(asFloatExpr(initSpread, "initial"), minSpread, maxSpread);

        if (compounding === "continuous") {
          const negTLit = allConst
            ? (lit((timeSpecs as number[]).map((ti) => -ti), t.Array(t.Float64)) as unknown as QfFloatArrExpr)
            : undefined;
          const wLit = allConst
            ? (lit(
                flows.map((cf) => (cf.cashFlow as number) * Math.exp(-(cf.zeroRate as number) * (cf.time as number))),
                t.Array(t.Float64),
              ) as unknown as QfFloatArrExpr)
            : undefined;
          const getIdx = (rec: Readonly<Record<string, unknown>>): QfIntArrExpr => (allConst ? idxLit : asIntArr(rec[sIdx]!));
          const getNegT = (rec: Readonly<Record<string, unknown>>): QfFloatArrExpr => (negTLit ?? asFloatArr(rec[sT]!));
          const getW = (rec: Readonly<Record<string, unknown>>): QfFloatArrExpr => (wLit ?? asFloatArr(rec[sW]!));

          if (allConst) {
            cur = cur
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                return {
                  ...(priceColName === undefined ? { [sMkt]: colOrConst(rec, opts.price, "price") } : {}),
                  [sZ]: initZExpr,
                };
              })
              .untyped();
          } else {
            cur = cur
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                return {
                  [sIdx]: idxLit,
                  ...(priceColName === undefined ? { [sMkt]: colOrConst(rec, opts.price, "price") } : {}),
                  [sZ]: initZExpr,
                };
              })
              .untyped()
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                const idxExpr = asIntArr(r[sIdx]!);
                return {
                  [sT]: buildFloatArr(rec, idxExpr, timeSpecs, "cashFlows.time").arr.map((ti) => ti.neg()),
                  [sCf]: buildFloatArr(rec, idxExpr, cfSpecs, "cashFlows.cashFlow"),
                  [sR]: buildFloatArr(rec, idxExpr, rateSpecs, "cashFlows.zeroRate"),
                };
              })
              .untyped()
              .assign((r) => {
                const idxExpr = asIntArr(r[sIdx]!);
                const negTs = asFloatArr(r[sT]!);
                const cfs = asFloatArr(r[sCf]!);
                const rs = asFloatArr(r[sR]!);
                return {
                  [sW]: idxExpr.arr.map((i) => cfs.arr.at(i).mul(rs.arr.at(i).mul(negTs.arr.at(i)).exp())),
                };
              })
              .untyped()
              .drop(sCf as never, sR as never)
              .untyped();
          }

          for (let iter = 0; iter < iterations; iter++) {
            cur = cur
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                const idxExpr = getIdx(rec);
                const w = getW(rec);
                const negTs = getNegT(rec);
                const z = fCol(rec, sZ);
                return {
                  [sPv]: idxExpr.arr.map((i) => w.arr.at(i).mul(z.mul(negTs.arr.at(i)).exp())),
                };
              })
              .untyped()
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                const idxExpr = getIdx(rec);
                const pv = asFloatArr(r[sPv]!);
                const negTs = getNegT(rec);
                const mkt = getMkt(rec);
                return {
                  [sFx]: pv.arr.sum().sub(mkt),
                  [sDfx]: idxExpr.arr.map((i) => pv.arr.at(i).mul(negTs.arr.at(i))).arr.sum(),
                };
              })
              .untyped()
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                const z = fCol(rec, sZ);
                const fx = fCol(rec, sFx);
                const dfx = fCol(rec, sDfx);
                const cand = z.sub(fx.div(dfx)) as unknown as QfFloatExpr;
                return {
                  [sZ]: when(
                    [[fx.abs().le(tolerance).or(dfx.abs().le(minDeriv)), z]],
                    when(
                      [
                        [cand.lt(lo), lo],
                        [cand.gt(hi), hi],
                      ],
                      cand,
                    ),
                  ),
                };
              })
              .untyped();
          }

          cur = cur
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const idxExpr = getIdx(rec);
              const w = getW(rec);
              const negTs = getNegT(rec);
              const z = fCol(rec, sZ);
              const mkt = getMkt(rec);
              return {
                [sFx]: idxExpr.arr.map((i) => w.arr.at(i).mul(z.mul(negTs.arr.at(i)).exp())).arr.sum().sub(mkt),
              };
            })
            .untyped()
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const z = fCol(rec, sZ);
              const residual = fCol(rec, sFx);
              const conv = residual.abs().le(tolerance).fillNull(false);
              return {
                [outName]: nullOnNonConverged ? when([[conv, z]], null) : z,
                [residualName]: residual,
                [convergedName]: conv,
              };
            })
            .untyped();

          const drops = [sZ, sPv, sFx, sDfx];
          if (!allConst) drops.push(sIdx, sT, sW);
          if (priceColName === undefined) drops.push(sMkt);
          return cur.drop(...(drops as never[])).typed<ZSpreadSchema<S, As>>();
        }

        // Periodic compounding via exact substitution u = z / m, b0_i = 1 + r_i / m, nPer_i = -m * t_i:
        // PV(u) = sum_i cf_i * (b0_i + u)^(nPer_i), PV'(u) = sum_i pv_i * nPer_i / (b0_i + u), z = u * m.
        const loUNum = minSpread / freq;
        const hiUNum = maxSpread / freq;
        const loU = lit(loUNum, t.Float64) as unknown as QfFloatExpr;
        const hiU = lit(hiUNum, t.Float64) as unknown as QfFloatExpr;
        const minDerivU = minDeriv * freq;
        const cfLit = allConst ? (lit(cfSpecs as number[], t.Array(t.Float64)) as unknown as QfFloatArrExpr) : undefined;
        const b0Vals = allConst ? (rateSpecs as number[]).map((ri) => 1 + ri / freq) : undefined;
        const b0Lit = b0Vals ? (lit(b0Vals, t.Array(t.Float64)) as unknown as QfFloatArrExpr) : undefined;
        const nPerLit = allConst
          ? (lit((timeSpecs as number[]).map((ti) => -freq * ti), t.Array(t.Float64)) as unknown as QfFloatArrExpr)
          : undefined;
        // For constant schedules, clamp u >= max(loU, 1e-9 - min(b0)) once so every (b0_i + u) > 0 with zero per-element CASE overhead.
        const constMinB0 = b0Vals ? Math.min(...b0Vals) : undefined;
        const effLoUNum = constMinB0 !== undefined ? Math.max(loUNum, 1e-9 - constMinB0) : loUNum;
        const effHiUNum = Math.max(hiUNum, effLoUNum);
        const effLoU = lit(effLoUNum, t.Float64) as unknown as QfFloatExpr;
        const effHiU = lit(effHiUNum, t.Float64) as unknown as QfFloatExpr;
        const initUExpr =
          initConst !== undefined
            ? (lit(Math.min(effHiUNum, Math.max(effLoUNum, initConst / freq)), t.Float64) as unknown as QfFloatExpr)
            : clampExpr(initZExpr.div(freq) as unknown as QfFloatExpr, effLoUNum, effHiUNum);
        const getIdx = (rec: Readonly<Record<string, unknown>>): QfIntArrExpr => (allConst ? idxLit : asIntArr(rec[sIdx]!));
        const getCf = (rec: Readonly<Record<string, unknown>>): QfFloatArrExpr => (cfLit ?? asFloatArr(rec[sCf]!));
        const getB0 = (rec: Readonly<Record<string, unknown>>): QfFloatArrExpr => (b0Lit ?? asFloatArr(rec[sR]!));
        const getNPer = (rec: Readonly<Record<string, unknown>>): QfFloatArrExpr => (nPerLit ?? asFloatArr(rec[sNPer]!));

        if (allConst) {
          cur = cur
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              return {
                ...(priceColName === undefined ? { [sMkt]: colOrConst(rec, opts.price, "price") } : {}),
                [sZ]: initUExpr,
              };
            })
            .untyped();
        } else {
          cur = cur
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              return {
                [sIdx]: idxLit,
                ...(priceColName === undefined ? { [sMkt]: colOrConst(rec, opts.price, "price") } : {}),
                [sZ]: initUExpr,
              };
            })
            .untyped()
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const idxExpr = asIntArr(r[sIdx]!);
              return {
                [sNPer]: buildFloatArr(rec, idxExpr, timeSpecs, "cashFlows.time").arr.map((ti) => ti.mul(-freq)),
                [sCf]: buildFloatArr(rec, idxExpr, cfSpecs, "cashFlows.cashFlow"),
                [sR]: buildFloatArr(rec, idxExpr, rateSpecs, "cashFlows.zeroRate").arr.map((ri) => lit(1, t.Float64).add(ri.div(freq))),
              };
            })
            .untyped();
        }

        const sBad = "__qf_zs_bad";
        for (let iter = 0; iter < iterations; iter++) {
          cur = cur
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const idxExpr = getIdx(rec);
              const cfs = getCf(rec);
              const b0 = getB0(rec);
              const nPer = getNPer(rec);
              const u = fCol(rec, sZ);
              return {
                [sPv]: idxExpr.arr.map((i) => {
                  const base = b0.arr.at(i).add(u);
                  const safeBase = allConst ? base : when([[base.gt(1e-12), base]], lit(1, t.Float64));
                  return cfs.arr.at(i).mul(safeBase.pow(nPer.arr.at(i)));
                }),
              };
            })
            .untyped()
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const idxExpr = getIdx(rec);
              const pv = asFloatArr(r[sPv]!);
              const b0 = getB0(rec);
              const nPer = getNPer(rec);
              const u = fCol(rec, sZ);
              const mkt = getMkt(rec);
              return {
                [sFx]: pv.arr.sum().sub(mkt),
                [sDfx]: idxExpr.arr
                  .map((i) => {
                    const base = b0.arr.at(i).add(u);
                    const safeBase = allConst ? base : when([[base.gt(1e-12), base]], lit(1, t.Float64));
                    return pv.arr.at(i).mul(nPer.arr.at(i)).div(safeBase);
                  })
                  .arr.sum(),
              };
            })
            .untyped()
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const u = fCol(rec, sZ);
              const fx = fCol(rec, sFx);
              const dfx = fCol(rec, sDfx);
              const cand = u.sub(fx.div(dfx)) as unknown as QfFloatExpr;
              return {
                [sZ]: when(
                  [[fx.abs().le(tolerance).or(dfx.abs().le(minDerivU)), u]],
                  when(
                    [
                      [cand.lt(effLoU), effLoU],
                      [cand.gt(effHiU), effHiU],
                    ],
                    cand,
                  ),
                ),
              };
            })
            .untyped();
        }

        cur = cur
          .assign((r) => {
            const rec = r as unknown as Readonly<Record<string, unknown>>;
            const idxExpr = getIdx(rec);
            const cfs = getCf(rec);
            const b0 = getB0(rec);
            const nPer = getNPer(rec);
            const u = fCol(rec, sZ);
            const mkt = getMkt(rec);
            return {
              [sFx]: idxExpr.arr
                .map((i) => {
                  const base = b0.arr.at(i).add(u);
                  const safeBase = allConst ? base : when([[base.gt(1e-12), base]], lit(1, t.Float64));
                  return cfs.arr.at(i).mul(safeBase.pow(nPer.arr.at(i)));
                })
                .arr.sum()
                .sub(mkt),
              ...(!allConst ? { [sBad]: b0.arr.filter((b) => b.add(u).le(0)).arr.len() } : {}),
            };
          })
          .untyped()
          .assign((r) => {
            const rec = r as unknown as Readonly<Record<string, unknown>>;
            const u = fCol(rec, sZ);
            const z = u.mul(freq);
            const residual = fCol(rec, sFx);
            const ok = allConst ? u.le(hiU).and(u.ge(loU)) : (r[sBad] as unknown as Expr<TInt, false>).eq(0);
            const conv = ok.and(residual.abs().le(tolerance)).fillNull(false);
            return {
              [outName]: nullOnNonConverged ? when([[conv, z]], null) : when([[ok, z]], null),
              [residualName]: when([[ok, residual]], null),
              [convergedName]: conv,
            };
          })
          .untyped();

        const drops = [sZ, sPv, sFx, sDfx];
        if (!allConst) drops.push(sIdx, sCf, sR, sNPer, sBad);
        if (priceColName === undefined) drops.push(sMkt);
        return cur.drop(...(drops as never[])).typed<ZSpreadSchema<S, As>>();
      }) as FrameFn<S, ZSpreadSchema<S, As>>;
    }

    const bondOptsObj = opts as ZSpreadBondOptions<As>;
    const bondSolver = solveFixedBondYield<S, ZSpreadSchema<S, As>>({
      caller: "qf.zSpread",
      price: bondOptsObj.price,
      couponRate: bondOptsObj.couponRate,
      maturity: bondOptsObj.maturity,
      face: bondOptsObj.face,
      frequency: bondOptsObj.frequency,
      zeroRate: bondOptsObj.zeroRate,
      as: asName,
      initial: opts.initial,
      min: minSpread,
      max: maxSpread,
      iterations,
      tolerance,
      nullOnNonConverged,
    });
    return ((frame: Frame<S>) => {
      const out = bondSolver(frame);
      if (typeof (out as unknown as { withRoles?: unknown }).withRoles === "function") {
        return out
          .untyped()
          .withRoles({
            assumptions: Object.freeze([
              "qf.zSpread(bond): flat zeroRate scalar (G-spread approximation rather than term zero curve)",
            ]),
          })
          .typed<ZSpreadSchema<S, As>>();
      }
      return out;
    }) as FrameFn<S, ZSpreadSchema<S, As>>;
  },
);

/**
 * Structural Merton (1974) credit model treating equity as a European call on firm assets `V` with strike `debt` `D`:
 * returns `{ equityValue, debtValue, d1, d2, distanceToDefault, riskNeutralPd, physicalPd, impliedSpread }`.
 * Computes `debtValue = D * exp(-r * T) * N(d2) + V * N(-d1)` directly to avoid catastrophic cancellation
 * on low-leverage firms (`debtValue > 0` and `impliedSpread >= 0`).
 * Returns `NULL` when `assetValue <= 0 || debt <= 0 || assetVol <= 0 || time <= 0`.
 */
export const mertonCredit: (opts: MertonCreditOptions) => MertonCreditResult = takes(
  "qf.mertonCredit",
  "1 assetValue debt rate assetVol time drift",
  (opts: MertonCreditOptions): MertonCreditResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.mertonCredit() takes an options record.");
    const V = asFloatExpr(opts.assetValue, "assetValue");
    const D = asFloatExpr(opts.debt, "debt");
    const r = asFloatExpr(opts.rate, "rate");
    const sigma = asFloatExpr(opts.assetVol, "assetVol");
    const T = asFloatExpr(opts.time, "time");
    const mu = opts.drift !== undefined ? asFloatExpr(opts.drift, "drift") : r;

    const valid = V.gt(0).and(D.gt(0)).and(sigma.gt(0)).and(T.gt(0)).and(r.notNull()).and(mu.notNull());
    const safeV = when([[V.gt(0), V]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const safeD = when([[D.gt(0), D]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const safeSig = when([[sigma.gt(0), sigma]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const safeT = when([[T.gt(0), T]], lit(1, t.Float64)) as unknown as QfFloatExpr;

    const sqrtT = safeT.sqrt() as unknown as QfFloatExpr;
    const volSqrtT = safeSig.mul(sqrtT) as unknown as QfFloatExpr;
    const logVD = safeV.div(safeD).ln() as unknown as QfFloatExpr;
    const halfVar = safeSig.mul(safeSig).mul(0.5) as unknown as QfFloatExpr;

    const d1Inner = logVD.add(r.add(halfVar).mul(safeT)).div(volSqrtT) as unknown as QfFloatExpr;
    const d2Inner = d1Inner.sub(volSqrtT) as unknown as QfFloatExpr;
    const ddInner = logVD.add(mu.sub(halfVar).mul(safeT)).div(volSqrtT) as unknown as QfFloatExpr;

    const discD = safeD.mul(r.mul(safeT).neg().exp()) as unknown as QfFloatExpr;
    const nd1 = normCdf(d1Inner);
    const nd2 = normCdf(d2Inner);
    const nNegD1 = normCdf(d1Inner.neg() as unknown as QfFloatExpr);
    const equityInner = safeV.mul(nd1).sub(discD.mul(nd2)) as unknown as QfFloatExpr;
    // Direct put-call parity form avoids V - equityValue cancellation when V >> D:
    const debtInner = discD.mul(nd2).add(safeV.mul(nNegD1)) as unknown as QfFloatExpr;
    const rnPdInner = normCdf(d2Inner.neg() as unknown as QfFloatExpr);
    const physPdInner = normCdf(ddInner.neg() as unknown as QfFloatExpr);
    const safeDebt = when([[debtInner.gt(0), debtInner]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const spreadInner = safeDebt.div(safeD).ln().neg().div(safeT).sub(r) as unknown as QfFloatExpr;

    return Object.freeze({
      equityValue: when([[valid, equityInner]], null) as unknown as QfFloatExpr,
      debtValue: when([[valid, debtInner]], null) as unknown as QfFloatExpr,
      d1: when([[valid, d1Inner]], null) as unknown as QfFloatExpr,
      d2: when([[valid, d2Inner]], null) as unknown as QfFloatExpr,
      distanceToDefault: when([[valid, ddInner]], null) as unknown as QfFloatExpr,
      riskNeutralPd: when([[valid, rnPdInner]], null) as unknown as QfFloatExpr,
      physicalPd: when([[valid, physPdInner]], null) as unknown as QfFloatExpr,
      impliedSpread: when([[valid.and(debtInner.gt(0)), spreadInner]], null) as unknown as QfFloatExpr,
    });
  },
);

// ---------------------------------------------------------------------------
// 8. Portfolio & Risk Parity (spec/financial-packs.md §3.3, decision 0124)
// ---------------------------------------------------------------------------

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
) => FrameFn<S, VolTargetWeightsSchema<S, Prefix, TargetVol>> = takes(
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

    const prefix = opts.prefix ?? "";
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
      if (priceCol !== undefined) {
        requireCol(frame, priceCol, { numeric: true, caller: "qf.volTargetWeights", label: "price" });
      } else {
        requireCol(frame, returnsCol!, { numeric: true, caller: "qf.volTargetWeights", label: "returns" });
      }
      for (const c of byList) requireCol(frame, c, { caller: "qf.volTargetWeights", label: "by" });
      requireCol(frame, timeCol, { caller: "qf.volTargetWeights", label: opts.on !== undefined ? "on" : "orderBy" });
      if (budgetCol !== undefined) requireCol(frame, budgetCol, { numeric: true, caller: "qf.volTargetWeights", label: "budget" });
      let u: Frame<DynamicSchema> = frame.untyped();
      const curRoles = u.roles();
      const existingEt = curRoles.roles.eventTime;
      if (existingEt === undefined || (existingEt === timeCol && curRoles.inferred.includes("eventTime"))) {
        u = u.withRoles({ eventTime: timeCol }).untyped();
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
) => FrameFn<S, RollingBetaSchema<S, Prefix>> = takes(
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
    const prefix = opts.prefix ?? "";
    const betaCol = ident(`${prefix}beta`);
    const alphaCol = ident(`${prefix}alpha`);
    const residCol = ident(`${prefix}residual`);
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const orderSpec = opts.orderBy ?? (opts.on ? [asc(ident(opts.on as string))] : undefined);

    const sX = "__qf_rb_x";
    const sY = "__qf_rb_y";
    const sXY = "__qf_rb_xy";
    const sXX = "__qf_rb_xx";
    const sN = "__qf_rb_n";
    const sSumX = "__qf_rb_sx";
    const sSumY = "__qf_rb_sy";
    const sSumXY = "__qf_rb_sxy";
    const sSumXX = "__qf_rb_sxx";
    const sSumN = "__qf_rb_sn";

    return ((frame: Frame<S>) => {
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
            [sXY]: when([[valid, x.mul(y)]], null),
            [sXX]: when([[valid, x.mul(x)]], null),
            [sN]: when([[valid, lit(1, t.Float64)]], null),
          };
        })
        .untyped()
        .assign((r) => ({
          [sSumX]: r[sX]!.cast(t.Float64).sum().roll(rollOpts as never),
          [sSumY]: r[sY]!.cast(t.Float64).sum().roll(rollOpts as never),
          [sSumXY]: r[sXY]!.cast(t.Float64).sum().roll(rollOpts as never),
          [sSumXX]: r[sXX]!.cast(t.Float64).sum().roll(rollOpts as never),
          [sSumN]: r[sN]!.cast(t.Float64).sum().roll(rollOpts as never),
        }))
        .untyped()
        .assign((r) => {
          const sx = r[sSumX]!.cast(t.Float64);
          const sy = r[sSumY]!.cast(t.Float64);
          const sxy = r[sSumXY]!.cast(t.Float64);
          const sxx = r[sSumXX]!.cast(t.Float64);
          const sn = r[sSumN]!.cast(t.Float64);
          const covNum = sxy.sub(sx.mul(sy).div(sn));
          const varDen = sxx.sub(sx.mul(sx).div(sn));
          const ok = sn.notNull().and(sn.ge(minPeriods)).and(varDen.gt(1e-18));
          return {
            [betaCol]: when([[ok, covNum.div(varDen)]], null),
          };
        })
        .untyped()
        .assign((r) => {
          const sx = r[sSumX]!.cast(t.Float64);
          const sy = r[sSumY]!.cast(t.Float64);
          const sn = r[sSumN]!.cast(t.Float64);
          const beta = r[betaCol]!.cast(t.Float64);
          const y = r[assetCol]!.cast(t.Float64).nanToNull();
          const x = r[factorCol]!.cast(t.Float64).nanToNull();
          return {
            [alphaCol]: when([[beta.notNull(), sy.div(sn).sub(beta.mul(sx.div(sn)))]], null),
            [residCol]: when([[beta.notNull().and(x.notNull()).and(y.notNull()), y.sub(beta.mul(x))]], null),
          };
        })
        .untyped()
        .drop(
          sX as never,
          sY as never,
          sXY as never,
          sXX as never,
          sN as never,
          sSumX as never,
          sSumY as never,
          sSumXY as never,
          sSumXX as never,
          sSumN as never,
        )
        .typed<RollingBetaSchema<S, Prefix>>();
    }) as FrameFn<S, RollingBetaSchema<S, Prefix>>;
  },
);

/**
 * Annualized Sortino ratio aggregate reduction: `(mean(r - rf) / sqrt(mean(min(0, r - mar)^2))) * sqrt(annualize)`.
 * Returns `NULL` when downside deviation is zero.
 */
export const sortino: (opts: SortinoOptions) => Agg<TFloat, true> = takes(
  "qf.sortino",
  "1 returns riskFree mar annualize",
  (opts: SortinoOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.sortino() takes an options record.");
    const ret = asFloatExpr(opts.returns, "returns");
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
    // Pure core NULL guard when no return falls below MAR (so ClickHouse returns NULL rather than Inf).
    const hasDownside = marDiff.min().where(marDiff.lt(0)).mul(0);
    const downsideDev = hasDownside.add(downside.mul(downside).mean()).pow(0.5);
    return excessMean.div(downsideDev).mul(scale) as unknown as Agg<TFloat, true>;
  },
);

/**
 * Calmar ratio aggregate reduction: `(mean(returns) * annualize) / abs(min(drawdown))`.
 * Returns `NULL` if no negative drawdown occurred (`min(drawdown) >= 0`).
 */
export const calmar: (opts: CalmarOptions) => Agg<TFloat, true> = takes(
  "qf.calmar",
  "1 returns drawdown annualize",
  (opts: CalmarOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.calmar() takes an options record.");
    const ret = asFloatExpr(opts.returns, "returns");
    const dd = asFloatExpr(opts.drawdown, "drawdown");
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", "qf.calmar({ annualize }) must be a positive finite number.");
    }
    const annReturn = ret.mean().mul(annualize);
    const maxDdMag = dd.min().where(dd.lt(0)).neg();
    return annReturn.div(maxDdMag) as unknown as Agg<TFloat, true>;
  },
);

/**
 * Annualized Information Ratio aggregate reduction: `(mean(r - benchmark) / std(r - benchmark)) * sqrt(annualize)`.
 */
export const informationRatio: (opts: InformationRatioOptions) => Agg<TFloat, true> = takes(
  "qf.informationRatio",
  "1 returns benchmark annualize ddof",
  (opts: InformationRatioOptions): Agg<TFloat, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.informationRatio() takes an options record.");
    const ret = asFloatExpr(opts.returns, "returns");
    const bench = asFloatExpr(opts.benchmark, "benchmark");
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", "qf.informationRatio({ annualize }) must be a positive finite number.");
    }
    const active = ret.sub(bench) as unknown as QfFloatExpr;
    return active.mean().div(active.std({ ddof: opts.ddof ?? 1 })).mul(Math.sqrt(annualize)) as unknown as Agg<TFloat, true>;
  },
);

/** Namespace bundle mirroring `@chdf/chdf/packs/qf` named exports. */
export const qf: QfNamespace = Object.freeze({
  diff,
  grad,
  normPdf,
  normCdf,
  bsPrice,
  bsGreeks,
  withBsGreeks,
  solveRoot,
  impliedVol,
  executionVsMid,
  drawdown,
  realizedVol,
  sharpe,
  forwardVol,
  eventVol,
  cleanVol,
  weightedVega,
  straddleApprox,
  impliedDailyMove,
  normalizedSkew,
  vrp,
  optionPnlDecomp,
  volRegime,
  parkinsonVol,
  volDrag,
  kellyFraction,
  bondPrice,
  bondMetrics,
  bondYtm,
  forwardRate,
  yieldButterfly,
  curveButterfly,
  carryRolldown,
  creditTriangle,
  cdsBasis,
  dts,
  zSpread,
  mertonCredit,
  volTargetWeights,
  rollingBeta,
  sortino,
  calmar,
  informationRatio,
});
