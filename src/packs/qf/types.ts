import type {
  AsSchema,
  ColType,
  CountCol,
  DynamicSchema,
  FixedDurationInput,
  Joined,
  NumericKey,
  OrderSpec,
  RowOf,
  Schema,
  Simplify,
  TBool,
  TDate,
  TDecimal,
  TFloat,
  TInt,
  TemporalKey,
} from "../../../spec/contracts.ts";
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
} from "../_types.ts";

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
      : {
          readonly [K in By | `${Prefix}var` | `${Prefix}cvar` | `${Prefix}tail_obs`]: K extends `${Prefix}tail_obs`
            ? CountCol
            : K extends `${Prefix}var` | `${Prefix}cvar`
              ? ColType<TFloat, true>
              : K extends keyof S
                ? S[K]
                : never;
        };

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
          : {
              readonly [K in
                | By
                | TimeCol
                | `${Prefix}gross_return`
                | `${Prefix}turnover`
                | `${Prefix}cost`
                | `${Prefix}net_return`
                | `${Prefix}nav`
                | `${Prefix}gross_leverage`
                | (HasVol extends true ? `${Prefix}realized_vol` | `${Prefix}diversification_ratio` : never)]: K extends
                | `${Prefix}gross_return`
                | `${Prefix}turnover`
                | `${Prefix}cost`
                | `${Prefix}net_return`
                | `${Prefix}nav`
                | `${Prefix}gross_leverage`
                | (HasVol extends true ? `${Prefix}realized_vol` | `${Prefix}diversification_ratio` : never)
                ? ColType<TFloat, true>
                : K extends keyof S
                  ? S[K]
                  : never;
            }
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
  /** Optional time-range window (e.g. `"30d"`). Mutually exclusive with `rows`. */
  readonly window?: FixedDurationInput;
  /** Trailing observation count (default `20` when `window` is omitted). Mutually exclusive with `window`. */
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
  /** Asset / entity partition column(s) for trailing volatility (defaults to annotated `entityKeys` role when omitted). */
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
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
  Asset extends keyof S & string = keyof S & string,
> {
  /** Per-asset periodic return column. */
  readonly returns: Ret;
  /** Per-asset portfolio weight column (shifted causally by `lagWeights` before applying to `returns`). */
  readonly weight: W;
  /** Asset / instrument key column(s) identifying each sleeve inside the portfolio. */
  readonly asset: Asset | readonly Asset[];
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

export type RollingSharpeSchema<S extends Schema, As extends string = "rolling_sharpe"> = PackSingleFloat<S, As>;

export type RollingSortinoSchema<S extends Schema, As extends string = "rolling_sortino"> = PackSingleFloat<S, As>;

export type PortfolioExposureSchema<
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
              readonly [K in
                | `${Prefix}net_exposure`
                | `${Prefix}gross_exposure`
                | `${Prefix}long_exposure`
                | `${Prefix}short_exposure`
                | `${Prefix}hhi`
                | `${Prefix}effective_n`
                | `${Prefix}max_abs_weight`]: ColType<TFloat, true>;
            } & {
              readonly [K in `${Prefix}long_count` | `${Prefix}short_count` | `${Prefix}position_count`]: CountCol;
            }
          >
        >;

export type BrinsonAttributionSchema<
  S extends Schema,
  Sector extends keyof S & string,
  By extends keyof S & string = never,
  Prefix extends string = "",
> = string extends keyof S
  ? DynamicSchema
  : string extends Sector
    ? DynamicSchema
    : string extends By
      ? DynamicSchema
      : string extends Prefix
        ? DynamicSchema
        : {
            readonly [K in
              | By
              | Sector
              | `${Prefix}portfolio_weight`
              | `${Prefix}benchmark_weight`
              | `${Prefix}active_weight`
              | `${Prefix}portfolio_return`
              | `${Prefix}benchmark_return`
              | `${Prefix}active_return`
              | `${Prefix}allocation`
              | `${Prefix}selection`
              | `${Prefix}interaction`
              | `${Prefix}total_effect`]: K extends
              | `${Prefix}portfolio_weight`
              | `${Prefix}benchmark_weight`
              | `${Prefix}active_weight`
              | `${Prefix}portfolio_return`
              | `${Prefix}benchmark_return`
              | `${Prefix}active_return`
              | `${Prefix}allocation`
              | `${Prefix}selection`
              | `${Prefix}interaction`
              | `${Prefix}total_effect`
              ? ColType<TFloat, true>
              : K extends keyof S
                ? S[K]
                : never;
          };

export type PeriodReturnsSchema<
  S extends Schema,
  By extends keyof S & string = never,
  PeriodCol extends string = "period_end",
  As extends string = "period_return",
> = string extends keyof S
  ? DynamicSchema
  : string extends By
    ? DynamicSchema
    : string extends PeriodCol
      ? DynamicSchema
      : string extends As
        ? DynamicSchema
        : {
            readonly [K in By | PeriodCol | "obs" | As]: K extends PeriodCol
              ? ColType<TDate, false>
              : K extends "obs"
                ? CountCol
                : K extends As
                  ? ColType<TFloat, true>
                  : K extends keyof S
                    ? S[K]
                    : never;
          };

export interface RollingSharpeOptions<
  S extends Schema = DynamicSchema,
  K extends NumericKey<S> = NumericKey<S>,
  As extends string = string,
> {
  /** Periodic return column name. */
  readonly returns: K;
  /** Per-period risk-free rate scalar (default `0`). */
  readonly riskFree?: number;
  /** Periods per year for `sqrt(annualize)` scaling (default `252`). */
  readonly annualize?: number;
  /** Degrees of freedom for trailing std (`1` sample default, or `0` population). */
  readonly ddof?: 0 | 1;
  /** Temporal column name used for time-windowed rolling or ascending order when `orderBy` is omitted. */
  readonly on?: TemporalKey<S>;
  /** Optional partition key(s), e.g. `"fund"` or `["fund", "strategy"]`. */
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  /** Explicit deterministic total order for row-based windows. */
  readonly orderBy?: OrderSpec;
  /** Optional time-range window (e.g. `"30d"`, `"90d"`). Mutually exclusive with `rows`. */
  readonly window?: FixedDurationInput;
  /** Trailing observation count (default `20` when `window` is omitted). */
  readonly rows?: number;
  /** Minimum observations required before emitting a value (default `ddof + 1`). */
  readonly minPeriods?: number;
  /** Output column name (default `"rolling_sharpe"`). */
  readonly as?: As;
}

export interface RollingSortinoOptions<
  S extends Schema = DynamicSchema,
  K extends NumericKey<S> = NumericKey<S>,
  As extends string = string,
> {
  /** Periodic return column name. */
  readonly returns: K;
  /** Per-period risk-free rate scalar (default `0`). */
  readonly riskFree?: number;
  /** Per-period minimum acceptable return threshold for downside deviation (defaults to `riskFree`). */
  readonly mar?: number;
  /** Periods per year for `sqrt(annualize)` scaling (default `252`). */
  readonly annualize?: number;
  /** Temporal column name used for time-windowed rolling or ascending order when `orderBy` is omitted. */
  readonly on?: TemporalKey<S>;
  /** Optional partition key(s), e.g. `"fund"` or `["fund", "strategy"]`. */
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  /** Explicit deterministic total order for row-based windows. */
  readonly orderBy?: OrderSpec;
  /** Optional time-range window (e.g. `"30d"`, `"90d"`). Mutually exclusive with `rows`. */
  readonly window?: FixedDurationInput;
  /** Trailing observation count (default `20` when `window` is omitted). */
  readonly rows?: number;
  /** Minimum observations required before emitting a value (default `2`). */
  readonly minPeriods?: number;
  /** Output column name (default `"rolling_sortino"`). */
  readonly as?: As;
}

export interface PortfolioExposureOptions<
  S extends Schema = DynamicSchema,
  W extends NumericKey<S> = NumericKey<S>,
  By extends keyof S & string = never,
  Prefix extends string = string,
> {
  /** Position weight column name (positive = long, negative = short). */
  readonly weight: W;
  /** Optional grouping column(s), e.g. `"date"` or `["date", "portfolio"]`. Pass `[]` or omit for whole-frame exposure. */
  readonly by?: By | readonly By[];
  /** Optional output column prefix (default `""`). */
  readonly prefix?: Prefix;
}

export interface BrinsonAttributionOptions<
  S extends Schema = DynamicSchema,
  Sector extends keyof S & string = keyof S & string,
  By extends keyof S & string = never,
  Prefix extends string = string,
> {
  /** Sector / asset-class bucket column name (e.g. `"sector"`). */
  readonly sector: Sector;
  /** Portfolio sector weight column name (`w_p`). */
  readonly portfolioWeight: NumericKey<S>;
  /** Benchmark sector weight column name (`w_b`). */
  readonly benchmarkWeight: NumericKey<S>;
  /** Portfolio sector return column name (`r_p`). */
  readonly portfolioReturn: NumericKey<S>;
  /** Benchmark sector return column name (`r_b`). */
  readonly benchmarkReturn: NumericKey<S>;
  /** Optional outer grouping column(s), e.g. `"date"` or `"fund"`. */
  readonly by?: By | readonly By[];
  /** Attribution model: `"bf"` (Brinson-Fachler, default) or `"bhb"` (Brinson-Hood-Beebower). */
  readonly model?: "bf" | "bhb";
  /** Optional output column prefix (default `""`). */
  readonly prefix?: Prefix;
}

export interface PeriodReturnsOptions<
  S extends Schema = DynamicSchema,
  By extends keyof S & string = never,
  PeriodCol extends string = "period_end",
  As extends string = "period_return",
> {
  /** Temporal column name (alias for `time`, default annotated `eventTime` or `"date"`). */
  readonly on?: TemporalKey<S>;
  /** Temporal column name (default annotated `eventTime` or `"date"`). */
  readonly time?: TemporalKey<S>;
  /** Price / NAV column name for end-of-period NAV returns (mutually exclusive with `returns`). */
  readonly price?: NumericKey<S>;
  /** Periodic simple return column name for compounded period returns (mutually exclusive with `price`). */
  readonly returns?: NumericKey<S>;
  /** Optional partition / entity key column(s), e.g. `"fund"` or `["fund", "class"]`. */
  readonly by?: By | readonly By[];
  /** Calendar period granularity: `"month"` (default) or `"quarter"`. */
  readonly period?: "month" | "quarter";
  /** Optional IANA time zone for `DateTime` / `DateTime64` columns (defaults to column zone or `"UTC"`). */
  readonly tz?: string;
  /** Output period-end date column name (default `"period_end"`). */
  readonly periodCol?: PeriodCol;
  /** Output period return column name (default `"period_return"`). */
  readonly as?: As;
  /** Optional deterministic tie-break column(s) for `price` mode when multiple rows share `(by, time)`. */
  readonly tieBreak?: string | readonly string[];
}

