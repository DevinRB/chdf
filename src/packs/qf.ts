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
  AsSchema,
  ColType,
  CountCol,
  DynamicSchema,
  Expr,
  ExprNode,
  FixedDurationInput,
  Frame,
  FrameFn,
  Joined,
  NumericKey,
  OrderSpec,
  RowOf,
  Schema,
  Simplify,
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
import { Ex, ascSpec, count as countImpl, isDeferred, literal, typeSpec, when as whenImpl } from "../expr.ts";
import { loadExpr } from "../load.ts";
import { given, takes } from "../takes.ts";
import { t as tImpl } from "../types.ts";
import { isDecimalCol, requireCol, requireColOrConst, requireFrame, requirePrefix } from "./_cols.ts";
import { INV_SQRT_2, asFloatExpr, byListOf } from "./_shared.ts";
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
const count = countImpl as unknown as typeof C.count;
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

export type CvarSchema<
  S extends Schema,
  By extends keyof S & string = never,
  Prefix extends string = "",
> = string extends keyof S
  ? DynamicSchema
  : string extends By
    ? DynamicSchema
    : string extends Prefix
      ? DynamicSchema
      : AsSchema<
          Simplify<
            Pick<S, By> & {
              readonly [K in `${Prefix}var` | `${Prefix}cvar` | `${Prefix}tail_obs`]: K extends `${Prefix}tail_obs`
                ? CountCol
                : ColType<TFloat, true>;
            }
          >
        >;

export type MaxDrawdownDurationSchema<S extends Schema, Prefix extends string = ""> =
  string extends Prefix
    ? DynamicSchema
    : PackAssign<
        S,
        {
          readonly [K in `${Prefix}underwater_bars` | `${Prefix}max_underwater_bars`]: ColType<TInt<64, true>, true>;
        }
      >;

export type PortfolioReturnsTimeCol<
  S extends Schema,
  On extends TemporalKey<S> | undefined,
  Order,
> = [On] extends [keyof S & string]
  ? On
  : Order extends keyof S & string
    ? Order
    : Order extends readonly [infer First, ...readonly unknown[]]
      ? First extends keyof S & string
        ? First
        : string
      : string;

export type PortfolioReturnsSchema<
  S extends Schema,
  TimeCol extends string,
  By extends keyof S & string = never,
  Prefix extends string = "",
  HasVol extends boolean = false,
> = string extends keyof S
  ? DynamicSchema
  : string extends TimeCol
    ? DynamicSchema
    : TimeCol extends keyof S
      ? string extends By
        ? DynamicSchema
        : string extends Prefix
          ? DynamicSchema
          : AsSchema<
              Simplify<
                Pick<S, By | TimeCol> & {
                  readonly [K in
                    | `${Prefix}gross_return`
                    | `${Prefix}turnover`
                    | `${Prefix}cost`
                    | `${Prefix}net_return`
                    | `${Prefix}nav`
                    | `${Prefix}gross_leverage`
                    | (HasVol extends true ? `${Prefix}realized_vol` | `${Prefix}diversification_ratio` : never)]: ColType<
                    TFloat,
                    true
                  >;
                }
              >
            >
      : DynamicSchema;

export type MertonInvertSchema<S extends Schema, Prefix extends string = ""> =
  string extends Prefix
    ? DynamicSchema
    : PackAssign<
        S,
        {
          readonly [K in
            | `${Prefix}asset_value`
            | `${Prefix}asset_vol`
            | `${Prefix}distance_to_default`
            | `${Prefix}risk_neutral_pd`
            | `${Prefix}converged`]: K extends `${Prefix}converged` ? ColType<TBool, false> : ColType<TFloat, true>;
        }
      >;

export type StressGridPnlCols<Prefix extends string> = {
  readonly [K in
    | `${Prefix}rate_pnl`
    | `${Prefix}credit_pnl`
    | `${Prefix}equity_pnl`
    | `${Prefix}vol_pnl`
    | `${Prefix}fx_pnl`
    | `${Prefix}total_pnl`]: ColType<TFloat, true>;
};

export type StressGridSchema<
  L extends Schema,
  R extends Schema,
  GroupBy extends string | undefined = undefined,
  Prefix extends string = "",
  RS extends string = "_scenario",
> = string extends keyof L
  ? DynamicSchema
  : string extends keyof R
    ? DynamicSchema
    : string extends Prefix
      ? DynamicSchema
      : string extends RS
        ? DynamicSchema
        : AsSchema<Joined<L, R, never, "inner", RS>> extends infer Base extends Schema
          ? [GroupBy] extends [undefined]
            ? PackAssign<Base, StressGridPnlCols<Prefix>>
            : string extends Exclude<GroupBy, undefined>
              ? DynamicSchema
              : PackAssign<Pick<Base, Extract<Exclude<GroupBy, undefined>, keyof Base>>, StressGridPnlCols<Prefix>>
          : DynamicSchema;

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
  /** Periodic return series in decimal units (e.g. daily simple returns). */
  readonly returns: QfNumInput;
  /** Per-period scalar risk-free rate matching `returns` frequency (e.g. `rf_annual / annualize`, default `0`). */
  readonly riskFree?: number;
  /** Periods per year used to annualize the ratio by `sqrt(annualize)` (default `252`). */
  readonly annualize?: number;
  /** Delta degrees of freedom for sample (`1`, default) or population (`0`) standard deviation. */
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
  /** Option time to expiry in years (or same unit as `fulcrumDays / dayCountBasis`). */
  readonly time: QfNumInput;
  /** Fulcrum tenor in days (default `30` days). */
  readonly fulcrumDays?: number;
  /** Days per year matching `time` (default `365`). */
  readonly dayCountBasis?: number;
  /** @deprecated Prefer `dayCountBasis`. Days per year matching `time` (default `365`). */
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
  /** Periodic return series in decimal units. */
  readonly returns: QfNumInput;
  /** Per-period scalar risk-free rate used in numerator excess return `mean(r) - rf` (default `0`). */
  readonly riskFree?: number;
  /** Per-period Minimum Acceptable Return downside threshold (defaults to `riskFree`; explicit `mar` overrides threshold independently of `riskFree`). */
  readonly mar?: number;
  /** Annualization factor (periods per year, default `252`). */
  readonly annualize?: number;
}

export interface CalmarOptions {
  /** Periodic return series in decimal units. */
  readonly returns: QfNumInput;
  /** Drawdown percentage series (non-positive, e.g. `drawdown_pct`). */
  readonly drawdown: QfNumInput;
  /** Annualization factor (periods per year, default `252`). */
  readonly annualize?: number;
  /** Annualized return convention: `"cagr"` (default, geometric `exp(mean(ln(1+r)) * annualize) - 1`, matching `empyrical`) or `"arithmetic"` (`mean(r) * annualize`). */
  readonly method?: "cagr" | "arithmetic";
}

export interface InformationRatioOptions {
  readonly returns: QfNumInput;
  readonly benchmark: QfNumInput;
  /** Annualization factor (periods per year, default `252`). */
  readonly annualize?: number;
  readonly ddof?: 0 | 1;
}

export interface VarHistoricalOptions {
  readonly returns: QfNumInput;
  /** Confidence level in `(0, 1)` (default `0.95`, i.e. 5th-percentile tail). */
  readonly confidence?: number;
  /** Sign convention: `"loss"` (default, positive loss magnitude `-quantile(1 - confidence)`) or `"return"` (signed quantile). */
  readonly sign?: "loss" | "return";
  /** Use ClickHouse approximate quantile instead of exact quantile (default `false`). */
  readonly approx?: boolean;
}

export interface CvarOptions<
  S extends Schema = DynamicSchema,
  K extends NumericKey<S> = NumericKey<S>,
  By extends keyof S & string = keyof S & string,
  Prefix extends string = string,
> {
  /** Return column name (periodic return in decimal). */
  readonly returns: K;
  /** Confidence level in `(0, 1)` (default `0.95`, i.e. worst 5% tail). Ignored when `threshold` is specified. */
  readonly confidence?: number;
  /** Sign convention: `"loss"` (default, positive loss magnitudes for `var` and `cvar`) or `"return"` (signed returns). */
  readonly sign?: "loss" | "return";
  /** Optional grouping key(s) (e.g. `"asset"` or `["book", "asset"]`). When omitted, aggregates across the entire frame. */
  readonly by?: By | readonly By[];
  /** Optional fixed return threshold override instead of empirical `quantile(1 - confidence)`. */
  readonly threshold?: number;
  /** Use approximate quantile for empirical threshold (default `false`). */
  readonly approx?: boolean;
  /** Output column prefix (default `""`), emitting `<prefix>var`, `<prefix>cvar`, and `<prefix>tail_obs`. */
  readonly prefix?: Prefix;
}

export interface SkewnessOptions {
  readonly returns: QfNumInput;
  /** Report biased population skewness `g1` (`true`, default) or sample bias-corrected `G1` (`false`, matching `scipy.stats.skew(..., bias=False)` / pandas). */
  readonly bias?: boolean;
  /** Optional shift subtracted before computing moments (`d = returns - anchor`) to prevent catastrophic cancellation when `|mean| / std` is large. */
  readonly anchor?: QfNumInput;
}

export interface KurtosisOptions {
  readonly returns: QfNumInput;
  /** Subtract 3 to report excess kurtosis relative to a normal distribution (default `true`). */
  readonly excess?: boolean;
  /** Report biased population kurtosis `g2` (`true`, default) or sample bias-corrected `G2` (`false`, matching `scipy.stats.kurtosis(..., bias=False)` / pandas). */
  readonly bias?: boolean;
  /** Optional shift subtracted before computing moments (`d = returns - anchor`) to prevent catastrophic cancellation when `|mean| / std` is large. */
  readonly anchor?: QfNumInput;
}

export interface CagrOptions {
  readonly returns: QfNumInput;
  /** Compounding periods per year (default `252`). */
  readonly annualize?: number;
}

export interface MaxDrawdownDurationOptions<
  S extends Schema = DynamicSchema,
  K extends NumericKey<S> = NumericKey<S>,
  Prefix extends string = string,
> {
  /** Equity / NAV / price level column. */
  readonly value: K;
  /** Temporal column used for ordering when `orderBy` is omitted. */
  readonly on?: TemporalKey<S>;
  /** Optional partition key(s) (e.g. `"asset"` or `["strategy", "asset"]`). */
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  /** Explicit deterministic total order (required if `on` is omitted and frame has no annotated `eventTime`). */
  readonly orderBy?: OrderSpec;
  /** Output column prefix (default `""`), emitting `<prefix>underwater_bars` and `<prefix>max_underwater_bars`. */
  readonly prefix?: Prefix;
}

export interface PortfolioReturnsOptions<
  S extends Schema = DynamicSchema,
  Ret extends NumericKey<S> = NumericKey<S>,
  W extends NumericKey<S> = NumericKey<S>,
  On extends TemporalKey<S> | undefined = TemporalKey<S> | undefined,
  Order extends OrderSpec | undefined = OrderSpec | undefined,
  By extends keyof S & string = keyof S & string,
  Prefix extends string = string,
  VolRows extends number | undefined = number | undefined,
> {
  /** Per-asset periodic return column. */
  readonly returns: Ret;
  /** Per-asset portfolio weight column (shifted causally by `lagWeights` before applying to `returns`). */
  readonly weight: W;
  /** Asset / instrument key column(s) identifying each sleeve inside the portfolio. */
  readonly asset: (keyof S & string) | readonly (keyof S & string)[];
  /** Time column (alternative to `orderBy`). */
  readonly on?: On;
  /** Optional portfolio / strategy grouping key(s) preserved alongside the time column. */
  readonly by?: By | readonly By[];
  /** Time order specification (column name or `OrderSpec`). */
  readonly orderBy?: Order;
  /**
   * Non-negative integer bar lag applied causally to `weight` per asset before computing execution returns
   * (default `1` to prevent same-bar execution lookahead; pass `0` if weights are already lagged).
   */
  readonly lagWeights?: number;
  /** One-way transaction cost in basis points applied to turnover `sum(|w_exec_t - w_exec_{t-1}|)` (default `0`). */
  readonly costBps?: number;
  /** Starting compounded NAV level (default `100`). */
  readonly baseNav?: number;
  /**
   * Optional trailing lookback window in bars (`>= 2`) for realized portfolio volatility and diversification ratio
   * (`sum(|w_exec_i| * vol_i) / realized_vol`), emitting `<prefix>realized_vol` and `<prefix>diversification_ratio`.
   */
  readonly volRows?: VolRows;
  /** Minimum observations required for rolling volatility when `volRows` is set (default `2`). */
  readonly minPeriods?: number;
  /** Degrees of freedom for rolling volatility (`1` sample default, or `0` population). */
  readonly ddof?: 0 | 1;
  /** Annualization factor for rolling volatility when `volRows` is set (default `252`). */
  readonly annualize?: number;
  /** Output column prefix (default `""`). */
  readonly prefix?: Prefix;
}

export interface MertonInvertOptions<Prefix extends string = string> {
  /** Column name or constant for observable firm equity value `E > 0`. */
  readonly equityValue: string | number;
  /** Column name or constant for observable annualized equity volatility `sigma_E > 0`. */
  readonly equityVol: string | number;
  /** Column name or constant for debt barrier / face value `D > 0`. */
  readonly debt: string | number;
  /** Column name or constant for continuous risk-free interest rate `r`. */
  readonly rate: string | number;
  /** Column name or constant for debt horizon `T > 0` in years. */
  readonly time: string | number;
  /** Optional column name or constant for physical asset drift `mu` used in Distance-to-Default (defaults to `rate`). */
  readonly drift?: string | number;
  /** Safeguarded 2D Newton-Raphson iterations (`1..16`, default `8`). */
  readonly iterations?: number;
  /** Relative residual tolerance for both equity value and equity vol convergence (default `1e-8`). */
  readonly tolerance?: number;
  /** Lower clamp bound for asset volatility `sigma_V` (default `1e-4`). */
  readonly minVol?: number;
  /** Upper clamp bound for asset volatility `sigma_V` (default `5.0`). */
  readonly maxVol?: number;
  /** When `true` (default), emit `NULL` in output metrics when convergence fails. */
  readonly nullOnNonConverged?: boolean;
  /** Output column prefix (default `""`), emitting `<prefix>asset_value`, `<prefix>asset_vol`, `<prefix>distance_to_default`, `<prefix>risk_neutral_pd`, `<prefix>converged`. */
  readonly prefix?: Prefix;
}

export interface StressGridOptions<
  GroupBy extends string | undefined = string | undefined,
  Prefix extends string = string,
  RS extends string = string,
> {
  /** Scenario name column on `scenarios` (default `"scenario"`). */
  readonly scenario?: string;
  /** Monetary market value / notional column on `holdings` (mutually exclusive with `notional`). */
  readonly marketValue?: string;
  /** Alias for `marketValue` on `holdings` (mutually exclusive with `marketValue`). */
  readonly notional?: string;
  /** Dollar DV01 column on `holdings` (dollar P&L per +1 bp drop in yield: `rate_pnl += -dv01 * rateShockBps`). */
  readonly dv01?: string;
  /** Bond convexity column on `holdings` (`rate_pnl += 0.5 * convexity * marketValue * (rateShockBps / 10000)^2`). */
  readonly convexity?: string;
  /** Dollar CS01 column on `holdings` (`credit_pnl = -cs01 * spreadShockBps`; mutually exclusive with `spreadDuration`). */
  readonly cs01?: string;
  /** Credit spread duration column on `holdings` (`credit_pnl = -spreadDuration * marketValue * (spreadShockBps / 10000)`; mutually exclusive with `cs01`). */
  readonly spreadDuration?: string;
  /** Normalized equity delta / beta column on `holdings` (`equity_pnl += delta * marketValue * equityShockPct`). */
  readonly delta?: string;
  /** Normalized equity gamma column on `holdings` (`equity_pnl += 0.5 * gamma * marketValue * equityShockPct^2`). */
  readonly gamma?: string;
  /** Dollar vega column on `holdings` (`vol_pnl = vega * volShockPts`). */
  readonly vega?: string;
  /** Monetary FX exposure column on `holdings` (`fx_pnl = fxExposure * fxShockPct`). */
  readonly fxExposure?: string;
  /** Parallel interest rate shock column on `scenarios` in basis points (e.g. `100` for +100 bps). */
  readonly rateShockBps?: string;
  /** Credit spread shock column on `scenarios` in basis points (e.g. `150` for +150 bps). */
  readonly spreadShockBps?: string;
  /** Equity market shock column on `scenarios` as decimal return (e.g. `-0.20` for -20%). */
  readonly equityShockPct?: string;
  /** Volatility shock column on `scenarios` in vol points matching `vega` (e.g. `+10`). */
  readonly volShockPts?: string;
  /** FX shock column on `scenarios` as decimal return (e.g. `-0.10`). */
  readonly fxShockPct?: string;
  /** Optional grouping column(s) (e.g. `["scenario"]` or `["scenario", "book"]`) to roll up scenario P&L in one ClickHouse pass. */
  readonly by?: GroupBy | readonly GroupBy[];
  /** @deprecated Prefer `by`. Optional grouping column(s) to roll up scenario P&L. */
  readonly groupBy?: GroupBy | readonly GroupBy[];
  /** Output P&L column prefix (default `""`). */
  readonly prefix?: Prefix;
  /** Suffix for colliding non-key columns from `scenarios` (default `"_scenario"`). */
  readonly suffix?: RS;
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
  readonly mertonInvert: typeof mertonInvert;
  readonly volTargetWeights: typeof volTargetWeights;
  readonly rollingBeta: typeof rollingBeta;
  readonly sortino: typeof sortino;
  readonly calmar: typeof calmar;
  readonly informationRatio: typeof informationRatio;
  readonly varHistorical: typeof varHistorical;
  readonly cvar: typeof cvar;
  readonly skewness: typeof skewness;
  readonly kurtosis: typeof kurtosis;
  readonly cagr: typeof cagr;
  readonly maxDrawdownDuration: typeof maxDrawdownDuration;
  readonly portfolioReturns: typeof portfolioReturns;
  readonly stressGrid: typeof stressGrid;
}

const INV_SQRT_2PI = 1 / /* @__PURE__ */ Math.sqrt(2 * Math.PI);
const TWO_OVER_SQRT_PI = 2 / /* @__PURE__ */ Math.sqrt(Math.PI);
const SQRT_2_OVER_PI = /* @__PURE__ */ Math.sqrt(2 / Math.PI);
const PARKINSON_DENOM = 4 * Math.LN2;

function f64Lit(n: number): ExprNode {
  if (!Number.isFinite(n)) fail("E-TYPE", `Expected finite numeric constant, got ${String(n)}.`);
  return literal(n, t.Float64).node as unknown as ExprNode;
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

const ZERO = /* @__PURE__ */ f64Lit(0);
const ONE = /* @__PURE__ */ f64Lit(1);
const TWO = /* @__PURE__ */ f64Lit(2);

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
export const diff: (expr: QfNumExpr, wrt: string | QfNumExpr) => QfFloatExpr = /* @__PURE__ */ takes(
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
) => { readonly [P in K[number]]: QfFloatExpr } = /* @__PURE__ */ takes(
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
export const normPdf: (x: QfNumInput) => QfFloatExpr = /* @__PURE__ */ takes("qf.normPdf", 1, (x: QfNumInput): QfFloatExpr => {
  const xf = asFloatExpr(x, "normPdf(x)");
  const expTerm = xf.mul(xf).mul(-0.5).exp();
  return expTerm.mul(INV_SQRT_2PI) as unknown as QfFloatExpr;
});

/** Standard normal CDF: `0.5 * erfc(-x / sqrt(2))` as a core Float64 `Expr`. */
export const normCdf: (x: QfNumInput) => QfFloatExpr = /* @__PURE__ */ takes("qf.normCdf", 1, (x: QfNumInput): QfFloatExpr => {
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
    if (!kind || typeof kind !== "object" || typeof (kind as { eq?: unknown }).eq !== "function") {
      fail("E-TYPE", 'kind must be "call", "put", or a string expression.');
    }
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
export const bsPrice: (opts: BsOptions) => QfFloatExpr = /* @__PURE__ */ takes(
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
export const bsGreeks: (opts: BsGreeksOptions) => BsGreeks = /* @__PURE__ */ takes(
  "qf.bsGreeks",
  "1 spot strike rate vol time kind dividend convention",
  (opts: BsGreeksOptions): BsGreeks => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.bsGreeks() takes an options record.");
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
) => FrameFn<S, WithBsGreeksSchema<S, Prefix>> = /* @__PURE__ */ takes(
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
    const prefix = requirePrefix(opts.prefix, "qf.withBsGreeks");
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
      requireFrame(frame, "qf.withBsGreeks");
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
) => FrameFn<S, SolveRootSchema<S, As>> = /* @__PURE__ */ takes(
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
      let cur: Frame<DynamicSchema> = (requireFrame(frame, "qf.solveRoot") as Frame<S>).untyped();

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
) => FrameFn<S, ImpliedVolSchema<S, As>> = /* @__PURE__ */ takes(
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
      requireFrame(frame, "qf.impliedVol");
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
) => Frame<ExecutionVsMidSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, On, RS, P, B, A>> = /* @__PURE__ */ takes(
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
    requireFrame(trades, "qf.executionVsMid", "trades", { serverOnly: true });
    requireFrame(quotes, "qf.executionVsMid", "quotes", { serverOnly: true });
    const on = opts.on ?? "sym";
    const time = opts.time ?? ["ts", "ts"];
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
) => FrameFn<S, DrawdownSchema<S, K, Prefix>> = /* @__PURE__ */ takes(
  "qf.drawdown",
  "1 value on by orderBy prefix",
  <
    S extends Schema,
    const K extends NumericKey<S>,
    const Prefix extends string = "",
  >(opts: DrawdownOptions<S, K, Prefix>): FrameFn<S, DrawdownSchema<S, K, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.drawdown() takes an options record.");
    const valCol = ident(opts.value);
    const prefix = requirePrefix(opts.prefix, "qf.drawdown");
    const peakName = ident(`${prefix}peak`);
    const ddName = ident(`${prefix}drawdown`);
    const ddPctName = ident(`${prefix}drawdown_pct`);
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const orderSpec = opts.orderBy ?? (opts.on ? [asc(ident(opts.on as string))] : undefined);

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.drawdown");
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
) => FrameFn<S, RealizedVolSchema<S, As>> = /* @__PURE__ */ takes(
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
      requireFrame(frame, "qf.realizedVol");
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

// ---------------------------------------------------------------------------
// 5. Volatility surface, term-structure, regime & sizing analytics (decision 0115)
// ---------------------------------------------------------------------------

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
export const volRegime: <
  S extends Schema,
  const K extends NumericKey<S>,
  const Prefix extends string = "",
>(
  opts: VolRegimeOptions<S, K, Prefix>,
) => FrameFn<S, VolRegimeSchema<S, Prefix>> = /* @__PURE__ */ takes(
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
    const prefix = requirePrefix(opts.prefix, "qf.volRegime");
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
      requireFrame(frame, "qf.volRegime");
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
) => FrameFn<S, ParkinsonVolSchema<S, As>> = /* @__PURE__ */ takes(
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
      requireFrame(frame, "qf.parkinsonVol");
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
    requireFrame(frame, cfg.caller);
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
) => FrameFn<S, BondYtmSchema<S, As>> = /* @__PURE__ */ takes(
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

// ---------------------------------------------------------------------------
// 7. Credit Risk (spec/financial-packs.md §3.2, decision 0124)
// ---------------------------------------------------------------------------

/**
 * Credit triangle approximation from spread `s`, recovery rate `R` (default `0.4`), and horizon `T` (default `1`):
 * `lgd = 1 - R`, `hazardRate = s / (1 - R)`, `survivalProb = exp(-hazardRate * T)`,
 * `riskNeutralPd = 1 - survivalProb` (with backward-compatible alias `defaultProb` pointing to the same risk-neutral PD).
 * Returns `NULL` when `recovery < 0 || recovery >= 1 || spread < 0 || horizon < 0`.
 */
export const creditTriangle: (opts: CreditTriangleOptions) => CreditTriangleResult = /* @__PURE__ */ takes(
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
export const cdsBasis: (opts: CdsBasisOptions) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.cdsBasis",
  "1 cdsSpread bondSpread",
  (opts: CdsBasisOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.cdsBasis() takes an options record.");
    return asFloatExpr(opts.cdsSpread, "cdsSpread").sub(asFloatExpr(opts.bondSpread, "bondSpread")) as unknown as QfFloatExpr;
  },
);

/** Ben Dor et al. (2007) Duration Times Spread: `spreadDuration * spread`. */
export const dts: (opts: DtsOptions) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.dts",
  "1 spreadDuration spread",
  (opts: DtsOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.dts() takes an options record.");
    return asFloatExpr(opts.spreadDuration, "spreadDuration").mul(asFloatExpr(opts.spread, "spread")) as unknown as QfFloatExpr;
  },
);

type QfIntArrExpr = Expr<TArray<TInt, false>, false>;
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
) => FrameFn<S, ZSpreadSchema<S, As>> = /* @__PURE__ */ takes(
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
        requireFrame(frame, "qf.zSpread");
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
export const mertonCredit: (opts: MertonCreditOptions) => MertonCreditResult = /* @__PURE__ */ takes(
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
      requireFrame(frame, "qf.volTargetWeights", undefined, { serverOnly: true });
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

// ---------------------------------------------------------------------------
// 9. Tail Risk, Distribution Diagnostics, Lagged Portfolios, KMV Calibration & Stress Grid (decision 0132)
// ---------------------------------------------------------------------------

/** Pure core Agg guard: returns `expr` when `cond` is true and the result is finite, or SQL `NULL` (never `±Inf`/`NaN`) otherwise. */
function aggGuard(cond: unknown, expr: unknown): Agg<TFloat, true> {
  const c = cond as { cast(type: unknown): { sub(n: number): { sqrt(): { mul(n: number): { add(v: unknown): { add(v: unknown): { nanToNull(): Agg<TFloat, true> } } } } } } };
  const e = expr as { mul(n: number): unknown };
  return c.cast(t.Float64).sub(0.5).sqrt().mul(0).add(e).add(e.mul(0)).nanToNull();
}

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
 * computes empirical VaR threshold `quantile(1 - confidence)` per group (or globally when `by` is omitted) via a
 * single-scan window pass, then aggregates `<prefix>var`, `<prefix>cvar` (conditional mean of returns `<= threshold`),
 * and `<prefix>tail_obs` in 100% pure ClickHouse SQL (zero nested aggregates, zero CTE rescans).
 */
export const cvar: <
  S extends Schema = DynamicSchema,
  const K extends NumericKey<S> = NumericKey<S>,
  const By extends keyof S & string = never,
  const Prefix extends string = "",
>(
  opts: CvarOptions<S, K, By, Prefix>,
) => FrameFn<S, CvarSchema<S, By, Prefix>> = /* @__PURE__ */ takes(
  "qf.cvar",
  "1 returns confidence sign by threshold approx prefix",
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
    const byList = opts.by === undefined ? [] : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const prefix = requirePrefix(opts.prefix, "qf.cvar");
    const varOut = ident(`${prefix}var`);
    const cvarOut = ident(`${prefix}cvar`);
    const tailObsOut = ident(`${prefix}tail_obs`);

    const sRet = "__qf_cvar_ret";
    const sQ = "__qf_cvar_q";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.cvar");
      requireCol(frame, retCol, { numeric: true, caller: "qf.cvar", label: "returns" });
      for (const c of byList) requireCol(frame, c, { caller: "qf.cvar", label: "by" });

      let staged = frame
        .untyped()
        .assign((r) => ({
          [sRet]: r[retCol]!.cast(t.Float64).nanToNull(),
        }))
        .untyped();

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
        const out = byList.length > 0 ? staged.groupBy(byList as never).agg(aggBuilder) : staged.agg(aggBuilder);
        return out.typed<CvarSchema<S, By, Prefix>>();
      }

      staged = staged
        .assign((r) => {
          const x = r[sRet]!.cast(t.Float64);
          const qAgg = opts.approx !== undefined ? x.quantile(p, { approx: opts.approx }) : x.quantile(p);
          return {
            [sQ]: byList.length > 0 ? qAgg.over({ by: byList as never }) : qAgg.over(),
          };
        })
        .untyped();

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
      const out = byList.length > 0 ? staged.groupBy(byList as never).agg(aggBuilder) : staged.agg(aggBuilder);
      return out.typed<CvarSchema<S, By, Prefix>>();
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
export const maxDrawdownDuration: <
  S extends Schema = DynamicSchema,
  const K extends NumericKey<S> = NumericKey<S>,
  const Prefix extends string = "",
>(
  opts: MaxDrawdownDurationOptions<S, K, Prefix>,
) => FrameFn<S, MaxDrawdownDurationSchema<S, Prefix>> = /* @__PURE__ */ takes(
  "qf.maxDrawdownDuration",
  "1 value on by orderBy prefix",
  <
    S extends Schema = DynamicSchema,
    const K extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
  >(
    opts: MaxDrawdownDurationOptions<S, K, Prefix>,
  ): FrameFn<S, MaxDrawdownDurationSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.maxDrawdownDuration() takes an options record.");
    const valCol = ident(opts.value);
    const prefix = requirePrefix(opts.prefix, "qf.maxDrawdownDuration");
    const uwCol = ident(`${prefix}underwater_bars`);
    const maxUwCol = ident(`${prefix}max_underwater_bars`);
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const orderSpec = opts.orderBy ?? (opts.on ? [asc(ident(opts.on as string))] : undefined);

    const sV = "__qf_mdd_v";
    const sIdx = "__qf_mdd_idx";
    const sPk = "__qf_mdd_pk";
    const sPkIdx = "__qf_mdd_pk_idx";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.maxDrawdownDuration");
      requireCol(frame, valCol, { numeric: true, caller: "qf.maxDrawdownDuration", label: "value" });
      if (byList) for (const c of byList) requireCol(frame, c, { caller: "qf.maxDrawdownDuration", label: "by" });
      if (opts.on !== undefined) requireCol(frame, opts.on as string, { caller: "qf.maxDrawdownDuration", label: "on" });
      const cumOpts = {
        ...(byList ? { by: byList } : {}),
        ...(orderSpec ? { orderBy: orderSpec } : {}),
      };
      return frame
        .untyped()
        .assign((r) => ({
          [sV]: r[valCol]!.cast(t.Float64).nanToNull(),
          [sIdx]: lit(1, t.Int64).sum().cum(cumOpts as never),
        }))
        .untyped()
        .assign((r) => ({
          [sPk]: r[sV]!.cast(t.Float64).max().cum(cumOpts as never),
        }))
        .untyped()
        .assign((r) => {
          const v = r[sV]!.cast(t.Float64);
          const pk = r[sPk]!.cast(t.Float64);
          const idx = r[sIdx]!.cast(t.Int64);
          return {
            [sPkIdx]: when([[v.notNull().and(pk.notNull()).and(v.ge(pk)), idx]], null).max().cum(cumOpts as never),
          };
        })
        .untyped()
        .assign((r) => {
          const v = r[sV]!.cast(t.Float64);
          const idx = r[sIdx]!.cast(t.Int64);
          const pkIdx = r[sPkIdx]!.cast(t.Int64);
          return {
            [uwCol]: when([[v.notNull().and(pkIdx.notNull()), idx.sub(pkIdx)]], null),
          };
        })
        .untyped()
        .assign((r) => ({
          [maxUwCol]: r[uwCol]!.cast(t.Int64).max().cum(cumOpts as never),
        }))
        .untyped()
        .drop(sV as never, sIdx as never, sPk as never, sPkIdx as never)
        .typed<MaxDrawdownDurationSchema<S, Prefix>>();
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
export const portfolioReturns: <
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
) => FrameFn<
  S,
  PortfolioReturnsSchema<S, PortfolioReturnsTimeCol<S, On, Order>, By, Prefix, [VolRows] extends [number] ? true : false>
> = /* @__PURE__ */ takes(
  "qf.portfolioReturns",
  "1 returns weight asset on by orderBy lagWeights costBps baseNav volRows minPeriods ddof annualize prefix",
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
    const retCol = ident(opts.returns);
    const weightCol = ident(opts.weight);
    const assetList = Array.isArray(opts.asset) ? opts.asset.map(ident) : [ident(opts.asset as string)];
    if (assetList.length === 0) fail("E-TYPE", "qf.portfolioReturns({ asset }) requires at least one asset key column.");
    const byList = opts.by === undefined ? [] : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const timeCol = orderTimeCol(opts.orderBy, opts.on as string | undefined, "qf.portfolioReturns()");
    const orderSpec = opts.orderBy ?? (opts.on !== undefined ? [asc(ident(opts.on as string))] : [asc(timeCol)]);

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

    const panelBy = [...new Set([...byList, ...assetList])];
    const groupKeys = [...byList, timeCol];
    const sqrtAnn = Math.sqrt(annualize);
    const costFactor = costBps / 10_000;

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.portfolioReturns", undefined, { serverOnly: true });
      requireCol(frame, retCol, { numeric: true, caller: "qf.portfolioReturns", label: "returns" });
      requireCol(frame, weightCol, { numeric: true, caller: "qf.portfolioReturns", label: "weight" });
      for (const c of assetList) requireCol(frame, c, { caller: "qf.portfolioReturns", label: "asset" });
      for (const c of byList) requireCol(frame, c, { caller: "qf.portfolioReturns", label: "by" });
      requireCol(frame, timeCol, { caller: "qf.portfolioReturns", label: opts.on !== undefined ? "on" : "orderBy" });

      let u = frame.untyped();
      const curRoles = u.roles();
      const existingEt = curRoles.roles.eventTime;
      if (existingEt === undefined || (existingEt === timeCol && curRoles.inferred.includes("eventTime"))) {
        u = u.withRoles({ eventTime: timeCol }).untyped();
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
        .untyped()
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
        .untyped()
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
          const out: Record<string, unknown> = { [sTurn]: turn, [sContrib]: contrib, [sAbsW]: absW };
          if (volRows !== undefined) {
            const av = r[sAssetVol]!.cast(t.Float64);
            out[sWVol] = when([[absW.notNull().and(av.notNull()), absW.mul(av)]], null);
            out[sMissVol] = when([[absW.notNull().and(av.isNull()), lit(1, t.Int64)]], lit(0, t.Int64));
          }
          return out as never;
        })
        .untyped();

      const portOrder = [asc(timeCol)];
      const portScope = { ...(byList.length > 0 ? { by: byList } : {}), orderBy: portOrder };

      let port = u
        .groupBy(groupKeys as never)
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
        .untyped()
        .assign((r) => {
          const g = r[grossCol]!.cast(t.Float64);
          const turn = r[turnCol]!.cast(t.Float64);
          const cost = when([[turn.notNull(), turn.mul(costFactor)]], null);
          return {
            [costCol]: cost,
            [netCol]: when([[g.notNull().and(cost.notNull()), g.sub(cost)]], null),
          };
        })
        .untyped()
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
        .untyped()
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
        .untyped()
        .assign((r) => {
          const cl = r[sCumLog]!.cast(t.Float64);
          const cw = r[sCumWiped]!.cast(t.Int64);
          const navExpr = when([[cw.eq(0), cl.exp().mul(baseNav)]], null);
          const out: Record<string, unknown> = { [navCol]: navExpr };
          if (volRows !== undefined) {
            const wvs = r[sWVolSum]!.cast(t.Float64);
            const mvs = r[sMissVolSum]!.cast(t.Int64);
            const rv = r[rVolCol]!.cast(t.Float64);
            out[divRatioCol] = when([[mvs.eq(0).and(wvs.notNull()).and(rv.notNull()).and(rv.gt(0)), wvs.div(rv)]], null);
          }
          return out as never;
        })
        .untyped();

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

      return port
        .drop(...(dropCols as never[]))
        .untyped()
        .select(...(selectOrder as [never, ...never[]]))
        .untyped()
        .withRoles({
          eventTime: timeCol,
          ...(byList.length > 0 ? { entityKeys: Object.freeze([...byList]) } : {}),
          uniqueOrder: true as const,
        })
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
export const mertonInvert: <
  S extends Schema = DynamicSchema,
  const Prefix extends string = "",
>(
  opts: MertonInvertOptions<Prefix>,
) => FrameFn<S, MertonInvertSchema<S, Prefix>> = /* @__PURE__ */ takes(
  "qf.mertonInvert",
  "1 equityValue equityVol debt rate time drift iterations tolerance minVol maxVol nullOnNonConverged prefix",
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
      let cur: Frame<DynamicSchema> = frame
        .untyped()
        .assign((r) => {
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
        })
        .untyped();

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
          .untyped()
          .assign((r) => {
            const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
            const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
            return {
              [sNd1]: normCdf(d1),
              [sNd2]: normCdf(d2),
              [sPdf]: normPdf(d1),
            };
          })
          .untyped()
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
          })
          .untyped();
      }

      return cur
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
        .untyped()
        .assign((r) => {
          const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
          return { [sNd1]: normCdf(d1), [sNd2]: normCdf(d2) };
        })
        .untyped()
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
        .untyped()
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
        .untyped()
        .drop(
          sValid as never,
          sE as never,
          sSigE as never,
          sD as never,
          sR as never,
          sMu as never,
          sT as never,
          sSqrtT as never,
          sDiscD as never,
          sTarget as never,
          sV as never,
          sSig as never,
          sD1 as never,
          sD2 as never,
          sNd1 as never,
          sNd2 as never,
          sPdf as never,
        )
        .typed<MertonInvertSchema<S, Prefix>>();
    }) as FrameFn<S, MertonInvertSchema<S, Prefix>>;
  },
);

/**
 * Declarative multi-asset scenario stress harness (`spec/financial-packs.md §3.3`, decision 0132):
 * cross-joins a `holdings` frame against a `scenarios` frame in one ClickHouse pass and computes per-holding
 * (or `by`-aggregated, deprecated alias `groupBy`) Taylor P&L decomposition:
 * - `<prefix>rate_pnl = -dv01 * rateShockBps + 0.5 * convexity * marketValue * (rateShockBps / 10000)^2`
 * - `<prefix>credit_pnl = -cs01 * spreadShockBps` (or `-spreadDuration * marketValue * (spreadShockBps / 10000)`)
 * - `<prefix>equity_pnl = delta * marketValue * equityShockPct + 0.5 * gamma * marketValue * equityShockPct^2`
 * - `<prefix>vol_pnl = vega * volShockPts`
 * - `<prefix>fx_pnl = fxExposure * fxShockPct`
 * - `<prefix>total_pnl = rate_pnl + credit_pnl + equity_pnl + vol_pnl + fx_pnl`.
 */
export const stressGrid: <
  L extends AnyFrame,
  R extends AnyFrame,
  const GroupBy extends string | undefined = undefined,
  const Prefix extends string = "",
  const RS extends string = "_scenario",
>(
  holdings: L,
  scenarios: R,
  opts?: StressGridOptions<GroupBy, Prefix, RS>,
) => Frame<StressGridSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, GroupBy, Prefix, RS>> = /* @__PURE__ */ takes(
  "qf.stressGrid",
  "3 scenario marketValue notional dv01 convexity cs01 spreadDuration delta gamma vega fxExposure rateShockBps spreadShockBps equityShockPct volShockPts fxShockPct by groupBy prefix suffix",
  <
    L extends AnyFrame,
    R extends AnyFrame,
    const GroupBy extends string | undefined = undefined,
    const Prefix extends string = "",
    const RS extends string = "_scenario",
  >(
    holdings: L,
    scenarios: R,
    opts: StressGridOptions<GroupBy, Prefix, RS> = {},
  ): Frame<StressGridSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, GroupBy, Prefix, RS>> => {
    requireFrame(holdings, "qf.stressGrid", "holdings");
    requireFrame(scenarios, "qf.stressGrid", "scenarios");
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

    const sKey = "__qf_sg_key";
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

    const leftFrame = holdings
      .untyped()
      .assign(() => ({ [sKey]: lit(1, t.UInt8) }))
      .untyped();

    const rightFrame = scenarios
      .untyped()
      .assign((r) => {
        const extra: Record<string, unknown> = { [sKey]: lit(1, t.UInt8) };
        if (rateShockCol !== undefined) extra[sRate] = r[rateShockCol]!.cast(t.Float64).nanToNull().fillNull(0);
        if (spreadShockCol !== undefined) extra[sSpread] = r[spreadShockCol]!.cast(t.Float64).nanToNull().fillNull(0);
        if (eqShockCol !== undefined) extra[sEq] = r[eqShockCol]!.cast(t.Float64).nanToNull().fillNull(0);
        if (volShockCol !== undefined) extra[sVol] = r[volShockCol]!.cast(t.Float64).nanToNull().fillNull(0);
        if (fxShockCol !== undefined) extra[sFx] = r[fxShockCol]!.cast(t.Float64).nanToNull().fillNull(0);
        return extra as never;
      })
      .untyped();

    const zero = (): QfFloatExpr => lit(0, t.Float64) as unknown as QfFloatExpr;
    const cleanNum = (r: Readonly<Record<string, any>>, col: string): QfFloatExpr =>
      r[col]!.cast(t.Float64).nanToNull().fillNull(0) as unknown as QfFloatExpr;

    const dropScratch: string[] = [sKey];
    if (rateShockCol !== undefined) dropScratch.push(sRate);
    if (spreadShockCol !== undefined) dropScratch.push(sSpread);
    if (eqShockCol !== undefined) dropScratch.push(sEq);
    if (volShockCol !== undefined) dropScratch.push(sVol);
    if (fxShockCol !== undefined) dropScratch.push(sFx);

    let grid = leftFrame
      .join(rightFrame, {
        on: [sKey] as never,
        how: "inner",
        expect: "m:m",
        suffix,
      })
      .untyped()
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
      .untyped()
      .assign((r) => ({
        [totalPnlCol]: r[ratePnlCol]!
          .cast(t.Float64)
          .add(r[creditPnlCol]!.cast(t.Float64))
          .add(r[equityPnlCol]!.cast(t.Float64))
          .add(r[volPnlCol]!.cast(t.Float64))
          .add(r[fxPnlCol]!.cast(t.Float64)),
      }))
      .untyped()
      .drop(...(dropScratch as never[]))
      .untyped();

    if (groupByList.length > 0) {
      const grpLabel = opts.by !== undefined ? "by" : "groupBy";
      for (const c of groupByList) requireCol(grid, c, { caller: "qf.stressGrid", label: grpLabel });
      grid = grid
        .groupBy(groupByList as never)
        .agg((r) => ({
          [ratePnlCol]: r[ratePnlCol]!.cast(t.Float64).sum(),
          [creditPnlCol]: r[creditPnlCol]!.cast(t.Float64).sum(),
          [equityPnlCol]: r[equityPnlCol]!.cast(t.Float64).sum(),
          [volPnlCol]: r[volPnlCol]!.cast(t.Float64).sum(),
          [fxPnlCol]: r[fxPnlCol]!.cast(t.Float64).sum(),
          [totalPnlCol]: r[totalPnlCol]!.cast(t.Float64).sum(),
        }))
        .untyped();
    }

    return grid.typed<StressGridSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, GroupBy, Prefix, RS>>();
  },
);

/** Namespace bundle mirroring `@chdf/chdf/packs/qf` named exports. */
export const qf: QfNamespace = /* @__PURE__ */ Object.freeze({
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
  mertonInvert,
  volTargetWeights,
  rollingBeta,
  sortino,
  calmar,
  informationRatio,
  varHistorical,
  cvar,
  skewness,
  kurtosis,
  cagr,
  maxDrawdownDuration,
  portfolioReturns,
  stressGrid,
});
