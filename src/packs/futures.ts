// Multi-expiry futures curves, commodity spreads, CME rates/Treasury basis & positioning pack
// (`@chdf/chdf/packs/futures`, §3.2, §5.6; decision 0126).
//
// Pure functions expanding eagerly to core chdf Expr and Frame nodes with zero runtime dependencies,
// zero prototype patching, zero custom IR nodes, and zero `fn.*` escape hatches:
// - Curve economics & storage (`rollYield`, `convenienceYield`, `calendarSpread`, `curveButterfly`)
// - Continuous futures stitching & return attribution (`continuousReturns`, `futuresReturnDecomp`, `panamaAdjust`)
// - CME commodity product spreads (`crackSpread`, `soybeanCrush`, `oilshare`, `cattleCrush`, `sparkSpread`, `darkSpread`)
// - CME rates & Treasury futures (`sofrFutures`, `treasuryBasis`, `cheapestToDeliver`)
// - Physical basis, seasonality & positioning (`physicalBasis`, `seasonalZScore`, `cotIndex`)
//
// Every plan produced by `@chdf/chdf/packs/futures` round-trips through `loadPlan(..., { mode: "safe" })`
// with zero `allowFunctions`, and every causal transform passes `checkCausal().ok === true` with zero opaque nodes.
//
// Citations:
// - CME Group, *What is Contango and Backwardation*: https://www.cmegroup.com/education/courses/introduction-to-ferrous-metals/what-is-contango-and-backwardation
// - CME Group, *A Guide to Understanding CME Group Rolling Futures Indices*: https://www.cmegroup.com/articles/2025/a-guide-to-understanding-cme-group-rolling-futures-indices.html
// - CME Group, *An Introduction to Crack Spreads*: https://www.cmegroup.com/articles/whitepapers/an-introduction-to-crack-spreads.html
// - CME Group, *Soybean Crush Reference Guide*: https://www.cmegroup.com/content/dam/cmegroup/education/files/soybean-crush-reference-guide.pdf
// - CME Group, *Why Soybean Oilshare Is Not Linear*: https://www.cmegroup.com/articles/2025/why-soybean-oilshare-is-not-linear.html
// - CME Group, *An Introduction to Cattle Feeding Spreads*: https://www.cmegroup.com/trading/agricultural/files/AC-378_CattleFeedingWhitePaper_r2.pdf
// - CME Group, *SOFR Futures and Options*: https://www.cmegroup.com/markets/interest-rates/secured-overnight-financing-rate
// - CME Group, *Treasury Analytics User Guide* (Conversion Factors, CTD, Implied Repo, Basis): https://www.cmegroup.com/tools-information/quikstrike/quikstrike-treasury-analytics-user-guide.html
// - CME Group, *Calculating the Dollar Value of a Basis Point (DV01)*: https://www.cmegroup.com/trading/interest-rates/files/Calculating_the_Dollar_Value_of_a_Basis_Point.pdf

import type * as C from "../../spec/contracts.ts";
import type {
  ColType,
  DynamicSchema,
  Expr,
  Frame,
  FrameFn,
  Measure,
  NumericKey,
  OrderSpec,
  Schema,
  TBool,
  TFloat,
  TStr,
  TemporalKey,
  TypeSpecs,
} from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { fail } from "../errors.ts";
import { ascSpec, descSpec, law as lawImpl, literal, ranking, when as whenImpl } from "../expr.ts";
import { takes } from "../takes.ts";
import { t as tImpl } from "../types.ts";
import { dualFrame, requireCol, requireFrame, requirePrefix } from "./_cols.ts";
import {
  INV_SQRT_2,
  asFloatExpr,
  byListOf,
  byScopeOf,
  frameColsOf,
  nonAdditiveRole,
  resolveByRole,
  resolvePackOrder,
  resolveTimeAlias,
  safeRoles,
  withOptionalRoles,
} from "./_shared.ts";
import type {
  FrameLike,
  PackAssign,
  PackFloatExpr,
  PackFloatFields,
  PackIntExpr,
  PackNumExpr,
  PackNumInput,
  PackSingleFloat,
  SameFrame,
  SchemaOfFrame,
} from "./_types.ts";

const t = tImpl as unknown as TypeSpecs;
const lit = literal as unknown as typeof C.lit;
const when = whenImpl as unknown as typeof C.when;
const asc = ascSpec as unknown as typeof C.asc;
const desc = descSpec as unknown as typeof C.desc;
const law = lawImpl as unknown as typeof C.law;
const rowNumber = ((options?: unknown) => ranking("rowNumber", options)) as unknown as typeof C.rowNumber;

export type FuturesIntExpr = PackIntExpr;
export type FuturesNumExpr = PackNumExpr;
export type FuturesNumInput = PackNumInput;
export type FuturesFloatExpr = PackFloatExpr;
export type FuturesColKey<S extends Schema> = string extends keyof S ? string : keyof S & string;
export type FuturesNumKey<S extends Schema> = string extends keyof S ? string : NumericKey<S>;
export type FuturesTimeKey<S extends Schema> = string extends keyof S ? string : TemporalKey<S>;

export type ContinuousReturnsSchema<S extends Schema, Prefix extends string = ""> =
  string extends Prefix
    ? DynamicSchema
    : PackAssign<
        S,
        {
          readonly [K in `${Prefix}roll_flag` | `${Prefix}return` | `${Prefix}index_level`]: K extends `${Prefix}roll_flag`
            ? ColType<TBool, false>
            : ColType<TFloat, true>;
        }
      >;

export type PanamaAdjustSchema<S extends Schema, As extends string = "panama_close"> = PackSingleFloat<S, As>;

export type CheapestToDeliverSchema<
  S extends Schema,
  Dv01 extends string | undefined = undefined,
> = PackAssign<
  S,
  {
    readonly [K in
      | "invoice_price"
      | "dirty_price"
      | "gross_basis"
      | "implied_repo_rate"
      | "carry"
      | "net_basis"
      | ([Dv01] extends [undefined] ? never : "futures_dv01")]: ColType<TFloat, true>;
  }
>;

export type SeasonalZScoreSchema<S extends Schema, Prefix extends string = ""> = PackFloatFields<
  S,
  Prefix,
  "seasonal_mean" | "seasonal_std" | "seasonal_z" | "seasonal_pct"
>;

export type CotIndexSchema<S extends Schema, Prefix extends string = ""> = PackFloatFields<
  S,
  Prefix,
  "net_position" | "net_pct_oi" | "cot_index"
>;

// ---------------------------------------------------------------------------
// Options & Result Interfaces
// ---------------------------------------------------------------------------

export interface RollYieldOptions {
  /** Near / front-month contract price `F1 > 0`. */
  readonly frontPrice: FuturesNumInput;
  /** Deferred / back-month contract price `F2 > 0`. */
  readonly backPrice: FuturesNumInput;
  /** Tenor spacing between contracts in years (`T2 - T1 > 0`). */
  readonly dt: FuturesNumInput;
  /** Return convention: `"log"` (default: `ln(F1 / F2) / dt`) or `"simple"` (`(F1 / F2 - 1) / dt`). */
  readonly method?: "log" | "simple";
}

export interface RollYieldResult {
  /** Annualized roll yield (`NULL` when `dt <= 0` or either price is `<= 0`). */
  readonly annualizedRollYield: FuturesFloatExpr;
  /** Calendar spread `frontPrice - backPrice`. */
  readonly calendarSpread: FuturesFloatExpr;
  /** Curve regime: `"backwardation"` (`front > back`), `"contango"` (`front < back`), `"flat"` (`front == back`), or `NULL`. */
  readonly regime: Expr<TStr, true>;
}

export interface ConvenienceYieldOptions {
  /** Spot commodity price `S > 0`. */
  readonly spot: FuturesNumInput;
  /** Futures price `F > 0`. */
  readonly future: FuturesNumInput;
  /** Continuously compounded risk-free financing rate `r` (decimal). */
  readonly rate: FuturesNumInput;
  /** Annualized continuous storage cost `u` (decimal, default `0`). */
  readonly storageCost?: FuturesNumInput;
  /** Time to contract maturity in years `T > 0`. */
  readonly time: FuturesNumInput;
}

export interface CalendarSpreadOptions {
  /** Near contract price. */
  readonly nearPrice: FuturesNumInput;
  /** Far contract price. */
  readonly farPrice: FuturesNumInput;
  /** When `true`, returns `(nearPrice - farPrice) / nearPrice` (`NULL` if `nearPrice == 0`); default `false`. */
  readonly relative?: boolean;
}

export interface CurveButterflyOptions {
  /** Front-leg futures price. */
  readonly front: FuturesNumInput;
  /** Belly (middle) futures price. */
  readonly belly: FuturesNumInput;
  /** Back-leg futures price. */
  readonly back: FuturesNumInput;
  /**
   * Sign convention when explicit weights are omitted:
   * - `"wings"` (default, CME futures-curve convention): `front - 2 * belly + back` (default weights `+1, -2, +1`).
   * - `"belly"` (rates-desk 2s5s10s convention, matching `qf.yieldButterfly`): `2 * belly - (front + back)` (default weights `-1, +2, -1`).
   */
  readonly convention?: "wings" | "belly";
  /** Weight on `front` (defaults to `+1` under `"wings"`, `-1` under `"belly"`). */
  readonly frontWeight?: FuturesNumInput;
  /** Weight on `belly` (defaults to `-2` under `"wings"`, `+2` under `"belly"`). */
  readonly bellyWeight?: FuturesNumInput;
  /** Weight on `back` (defaults to `+1` under `"wings"`, `-1` under `"belly"`). */
  readonly backWeight?: FuturesNumInput;
}

export interface ContinuousReturnsOptions<S extends Schema = DynamicSchema, Prefix extends string = string> {
  /** Active-contract close price column. */
  readonly close: FuturesNumKey<S>;
  /** Contract identifier column (e.g. `"CLM5"`, `"CLN5"`). A change vs. the prior bar flags a roll. */
  readonly contract: FuturesColKey<S>;
  /** Explicit deterministic total order (e.g. `"date"` or `[asc("date")]`). */
  readonly orderBy?: OrderSpec;
  /** Optional temporal column name used for ordering when `orderBy` is omitted. */
  readonly on?: FuturesTimeKey<S>;
  /** Optional partition key(s), e.g. `"root"` or `"symbol"`. */
  readonly by?: FuturesColKey<S> | readonly FuturesColKey<S>[];
  /**
   * Optional column holding the outgoing contract's close price on roll switch bars.
   * When provided, roll bars compute `prevContractClose / shift(close, 1) - 1` (zero roll-gap jump).
   * When omitted, roll switch bars record a `0` return.
   */
  readonly prevContractClose?: FuturesNumKey<S>;
  /** Starting excess-return index level on bar 0 (default `100`). */
  readonly baseLevel?: number;
  /**
   * Policy for `NULL` / `NaN` settlement closes within the same contract:
   * - `"carry"` (default): causally carry forward the last valid close within each contract so missing bars emit
   *   `return = NULL` (holding `index_level` flat) and the next valid bar or roll bar computes its return against
   *   the last valid prior close with zero permanent PnL drift.
   * - `"skip"`: compare strictly against the immediately preceding bar (`shift(1)`), emitting `return = NULL`
   *   on both the missing bar and the bar following it.
   */
  readonly missingClose?: "carry" | "skip";
  /** Output column prefix (default `""`), emitting `<prefix>roll_flag`, `<prefix>return`, and `<prefix>index_level`. */
  readonly prefix?: Prefix;
}

export interface FuturesReturnDecompOptions {
  /** Spot price return component (decimal). */
  readonly spotReturn: FuturesNumInput;
  /** Roll yield return component (decimal). */
  readonly rollReturn: FuturesNumInput;
  /** Collateral / cash-yield return component (decimal, default `0`). */
  readonly collateralReturn?: FuturesNumInput;
  /** Combination convention: `"additive"` (default) or `"multiplicative"`. */
  readonly compounding?: "additive" | "multiplicative";
}

export interface FuturesReturnDecompResult {
  readonly spotReturn: FuturesFloatExpr;
  readonly rollReturn: FuturesFloatExpr;
  readonly collateralReturn: FuturesFloatExpr;
  readonly excessReturn: FuturesFloatExpr;
  readonly totalReturn: FuturesFloatExpr;
}

export interface PanamaAdjustOptions<S extends Schema = DynamicSchema, As extends string = string> {
  /** Active-contract close price column. */
  readonly close: FuturesNumKey<S>;
  /** Contract identifier column. A change vs. the prior bar flags a roll. */
  readonly contract: FuturesColKey<S>;
  /** Outgoing contract close price column on roll bars (used to compute `rollGap = close - prevContractClose`). */
  readonly prevContractClose: FuturesNumKey<S>;
  /** Explicit deterministic total order (e.g. `"date"` or `[asc("date")]`). */
  readonly orderBy?: OrderSpec;
  /** Optional temporal column name used for ordering when `orderBy` is omitted. */
  readonly on?: FuturesTimeKey<S>;
  /** Optional partition key(s), e.g. `"root"` or `"symbol"`. */
  readonly by?: FuturesColKey<S> | readonly FuturesColKey<S>[];
  /** Output column name (default `"panama_close"`). */
  readonly as?: As;
}

export interface CrackSpreadPresetOptions {
  /** Standard refinery crack preset: `"3:2:1"`, `"5:3:2"`, or `"1:1"`. */
  readonly preset: "3:2:1" | "5:3:2" | "1:1";
  /** Crude oil price in $/bbl (e.g. WTI or Brent). */
  readonly crude: FuturesNumInput;
  /** Gasoline (RBOB) price in $/gal (required for `"3:2:1"` and `"5:3:2"`). */
  readonly gasoline?: FuturesNumInput;
  /** Distillate (ULSD / Heating Oil) price in $/gal (required for `"3:2:1"` and `"5:3:2"`). */
  readonly distillate?: FuturesNumInput;
  /** Single refined product price in $/gal (for `"1:1"` preset). */
  readonly product?: FuturesNumInput;
  /** Gallons per barrel conversion factor (default `42`). */
  readonly gallonsPerBarrel?: FuturesNumInput;
}

export interface CrackSpreadCustomOptions {
  readonly preset?: undefined;
  /** Crude oil price in $/bbl. */
  readonly crude: FuturesNumInput;
  /** Gasoline price in $/gal. */
  readonly gasoline: FuturesNumInput;
  /** Distillate price in $/gal. */
  readonly distillate: FuturesNumInput;
  /** Number of crude barrels in the spread ratio (must be `> 0`). */
  readonly crudeRatio: FuturesNumInput;
  /** Number of gasoline barrels in the spread ratio. */
  readonly gasRatio: FuturesNumInput;
  /** Number of distillate barrels in the spread ratio. */
  readonly distRatio: FuturesNumInput;
  /** Gallons per barrel conversion factor (default `42`). */
  readonly gallonsPerBarrel?: FuturesNumInput;
}

export type CrackSpreadOptions = CrackSpreadPresetOptions | CrackSpreadCustomOptions;

export interface SoybeanCrushOptions {
  /** Soybean price (`$/bu` by default, or `cents/bu` when `beanUnits: "cents_per_bu"` for raw CME `ZS` quotes; 60 lb bushel). */
  readonly beans: FuturesNumInput;
  /** Soybean meal price in $/short ton (2,000 lb). */
  readonly meal: FuturesNumInput;
  /** Soybean oil price (cents/lb by default, or $/lb when `oilUnits: "dollars_per_lb"`). */
  readonly oil: FuturesNumInput;
  /** Soybean quoting units: `"dollars_per_bu"` (default) or `"cents_per_bu"` (raw CME `ZS` futures quotes, divided by 100). */
  readonly beanUnits?: "dollars_per_bu" | "cents_per_bu";
  /** Oil price quoting units: `"cents_per_lb"` (default, CME ZL quote) or `"dollars_per_lb"`. */
  readonly oilUnits?: "cents_per_lb" | "dollars_per_lb";
  /** Pounds of soybean meal yielded per 60 lb bushel (default `44`, i.e. `0.022` short tons/bu). */
  readonly mealYieldLb?: FuturesNumInput;
  /** Pounds of soybean oil yielded per 60 lb bushel (default `11`). */
  readonly oilYieldLb?: FuturesNumInput;
}

export interface OilshareOptions {
  /** Soybean meal price in $/short ton (2,000 lb). */
  readonly meal: FuturesNumInput;
  /** Soybean oil price (cents/lb by default, or $/lb when `oilUnits: "dollars_per_lb"`). */
  readonly oil: FuturesNumInput;
  /** Oil price quoting units: `"cents_per_lb"` (default) or `"dollars_per_lb"`. */
  readonly oilUnits?: "cents_per_lb" | "dollars_per_lb";
  /** Pounds of soybean meal yielded per bushel (default `44`). */
  readonly mealYieldLb?: FuturesNumInput;
  /** Pounds of soybean oil yielded per bushel (default `11`). */
  readonly oilYieldLb?: FuturesNumInput;
}

export interface CattleCrushOptions {
  /** Live cattle price (`$/cwt` / `cents/lb`, or `$/lb` when `cattleUnits: "dollars_per_lb"`). */
  readonly liveCattle: FuturesNumInput;
  /** Feeder cattle price (`$/cwt` / `cents/lb`, or `$/lb` when `cattleUnits: "dollars_per_lb"`). */
  readonly feederCattle: FuturesNumInput;
  /** Corn price (`$/bu` by default, or `cents/bu` when `cornUnits: "cents_per_bu"` for raw CME `ZC` quotes). */
  readonly corn: FuturesNumInput;
  /** Finished live steer weight in pounds (default `1250`). */
  readonly liveWeightLb?: FuturesNumInput;
  /** Placed feeder steer weight in pounds (default `750`). */
  readonly feederWeightLb?: FuturesNumInput;
  /** Corn feed consumption in bushels per head (default `50`). */
  readonly cornBushels?: FuturesNumInput;
  /**
   * Quoting convention for cattle prices:
   * - `"dollars_per_cwt"` (default) or `"cents_per_lb"`: uses factor `weightLb / 100`.
   * - `"dollars_per_lb"`: uses factor `weightLb` directly.
   */
  readonly cattleUnits?: "dollars_per_cwt" | "cents_per_lb" | "dollars_per_lb";
  /** Corn quoting units: `"dollars_per_bu"` (default) or `"cents_per_bu"` (raw CME `ZC` futures quotes, divided by 100). */
  readonly cornUnits?: "dollars_per_bu" | "cents_per_bu";
}

export interface SparkSpreadOptions {
  /** Electricity price in $/MWh. */
  readonly power: FuturesNumInput;
  /** Natural gas price in $/MMBtu. */
  readonly gas: FuturesNumInput;
  /** Power plant heat rate in MMBtu/MWh (default `7.0`). */
  readonly heatRate?: FuturesNumInput;
}

export interface DarkSpreadOptions {
  /** Electricity price in $/MWh. */
  readonly power: FuturesNumInput;
  /** Coal thermal input price matching `heatRate` units. */
  readonly coal: FuturesNumInput;
  /** Coal plant heat rate (default `9.0`). */
  readonly heatRate?: FuturesNumInput;
  /** Optional carbon allowance price ($/tCO2, default `0`). */
  readonly carbon?: FuturesNumInput;
  /** Optional carbon emissions intensity (tCO2/MWh, default `0`). */
  readonly emissionFactor?: FuturesNumInput;
}

export interface SofrFuturesOptions {
  /** CME SOFR futures price on the 100-minus-rate IMM scale (e.g. `95.25` -> `4.75%`). */
  readonly price: FuturesNumInput;
  /** Contract specification: `"SR3"` (3-month SOFR, DV01 = $25, default) or `"SR1"` (1-month SOFR, DV01 = $41.67). */
  readonly contract?: "SR3" | "SR1";
  /** Optional annualized short-rate volatility `sigma_r` (decimal, e.g. `0.01` for 100 bp/yr) for convexity adjustment. */
  readonly rateVol?: FuturesNumInput;
  /** Optional start of accrual period in years `T1 >= 0` (required with `rateVol` and `t2`). */
  readonly t1?: FuturesNumInput;
  /** Optional end of accrual period in years `T2 >= T1` (required with `rateVol` and `t1`). */
  readonly t2?: FuturesNumInput;
  /**
   * Convexity adjustment model:
   * - `"in_arrears"` (default, exact Ho-Lee compounded SOFR in-arrears): `0.5 * rateVol^2 * (t1 * t2 + (t2 - t1)^2 / 3)`.
   * - `"forward"` (classic forward-looking Eurodollar / IBOR): `0.5 * rateVol^2 * t1 * t2`.
   */
  readonly compounding?: "in_arrears" | "forward";
}

export interface SofrFuturesResult {
  /** Futures-implied annualized rate `(100 - price) / 100`. */
  readonly impliedRate: FuturesFloatExpr;
  /** Dollar value of 1 bp per contract (`25` for `SR3`, `41.67` for `SR1`). */
  readonly dv01: FuturesFloatExpr;
  /** Ho-Lee convexity adjustment (`0.5 * rateVol^2 * (t1 * t2 + (t2 - t1)^2 / 3)` under `"in_arrears"` default, or `0.5 * rateVol^2 * t1 * t2` under `"forward"`; `0` when omitted; `NULL` when `rateVol < 0`, `t1 < 0`, or `t2 < t1`). */
  readonly convexityAdjustment: FuturesFloatExpr;
  /** Convexity-adjusted implied forward rate `impliedRate - convexityAdjustment`. */
  readonly impliedForwardRate: FuturesFloatExpr;
}

export interface TreasuryBasisOptions {
  /** Cash bond clean price (per 100 face). */
  readonly cleanPrice: FuturesNumInput;
  /** Treasury futures price (per 100 face). */
  readonly futuresPrice: FuturesNumInput;
  /** CME delivery conversion factor `CF > 0`. */
  readonly conversionFactor: FuturesNumInput;
  /** Accrued interest at settlement `AI0` (default `0`). */
  readonly accruedSettle?: FuturesNumInput;
  /** Accrued interest at futures delivery `AI1` (default `0`). */
  readonly accruedDelivery?: FuturesNumInput;
  /** Interim coupon received before delivery `C` (default `0`). */
  readonly interimCoupon?: FuturesNumInput;
  /**
   * Optional calendar days from interim coupon payment date to futures delivery (`0 <= d_c <= daysToDelivery`, default `0`).
   * When `> 0`, includes interim coupon repo reinvestment in both `carry` (`C * (1 + r_repo * d_c / basis)`)
   * and CME exact `impliedRepoRate` (`(invoicePrice + C - dirtyPrice) / (dirtyPrice * (D / basis) - C * (d_c / basis))`).
   */
  readonly daysFromCouponToDelivery?: FuturesNumInput;
  /** Calendar days from settlement to futures delivery `D > 0`. */
  readonly daysToDelivery: FuturesNumInput;
  /** Term repo financing rate `r_repo` (decimal). */
  readonly repoRate: FuturesNumInput;
  /** Optional cash bond DV01; when provided, emits `futuresDv01 = bondDv01 / conversionFactor`. */
  readonly bondDv01?: FuturesNumInput;
  /** Money-market day-count denominator (default `360`). */
  readonly dayCountBasis?: FuturesNumInput;
}

export interface TreasuryBasisResult {
  /** Delivery invoice price `futuresPrice * conversionFactor + accruedDelivery`. */
  readonly invoicePrice: FuturesFloatExpr;
  /** Cash bond dirty (full) price `cleanPrice + accruedSettle`. */
  readonly dirtyPrice: FuturesFloatExpr;
  /** Gross basis `cleanPrice - futuresPrice * conversionFactor`. */
  readonly grossBasis: FuturesFloatExpr;
  /** Annualized CME implied repo rate `(invoicePrice + C - dirtyPrice) / (dirtyPrice * (D / basis) - C * (d_c / basis))`. */
  readonly impliedRepoRate: FuturesFloatExpr;
  /** Financing carry `(AI1 - AI0 + C * (1 + repoRate * d_c / basis)) - dirtyPrice * repoRate * (D / basis)`. */
  readonly carry: FuturesFloatExpr;
  /** Net basis (basis after carry) `grossBasis - carry`. */
  readonly netBasis: FuturesFloatExpr;
  /** Futures-equivalent DV01 `bondDv01 / conversionFactor` (present when `bondDv01` is provided). */
  readonly futuresDv01?: FuturesFloatExpr;
}

export interface CheapestToDeliverOptions<
  S extends Schema = DynamicSchema,
  Dv01 extends FuturesNumKey<S> | undefined = FuturesNumKey<S> | undefined,
> {
  /** Futures contract column name (e.g. `"TYH6"`). */
  readonly contract: FuturesColKey<S>;
  /** Optional observation date column name (alias `on`; defaults to annotated `eventTime` role when declared, partitioning delivery baskets by `(contract, date)`). */
  readonly date?: FuturesColKey<S>;
  /** Alias for `date`: optional observation date / time column name (defaults to annotated `eventTime` role when declared). */
  readonly on?: FuturesColKey<S>;
  /** Bond identifier column name (e.g. CUSIP or ISIN) used for deterministic tie-breaking. */
  readonly bondId: FuturesColKey<S>;
  /** Cash bond clean price column name. */
  readonly cleanPrice: FuturesNumKey<S>;
  /** Treasury futures price column name. */
  readonly futuresPrice: FuturesNumKey<S>;
  /** Conversion factor column name. */
  readonly conversionFactor: FuturesNumKey<S>;
  /** Optional accrued interest at settlement column name. */
  readonly accruedSettle?: FuturesNumKey<S>;
  /** Optional accrued interest at delivery column name. */
  readonly accruedDelivery?: FuturesNumKey<S>;
  /** Optional interim coupon column name. */
  readonly interimCoupon?: FuturesNumKey<S>;
  /** Optional calendar days from interim coupon payment date to delivery column name (for interim coupon repo reinvestment). */
  readonly daysFromCouponToDelivery?: FuturesNumKey<S>;
  /** Days to delivery column name. */
  readonly daysToDelivery: FuturesNumKey<S>;
  /** Term repo rate column name. */
  readonly repoRate: FuturesNumKey<S>;
  /** Optional cash bond DV01 column name; emits `futures_dv01` when provided. */
  readonly bondDv01?: Dv01;
  /** Money-market day-count denominator (default `360`). */
  readonly dayCountBasis?: number;
  /** CTD selection criterion: `"max_irr"` (default, highest implied repo rate) or `"min_net_basis"` (lowest net basis). */
  readonly criterion?: "max_irr" | "min_net_basis";
}

export interface PhysicalBasisOptions {
  /** Physical / cash spot price. */
  readonly spot: FuturesNumInput;
  /** Benchmark futures price. */
  readonly future: FuturesNumInput;
  /** When `true`, returns `(spot - future) / future` (`NULL` when `future == 0`); default `false`. */
  readonly relative?: boolean;
}

export interface SeasonalZScoreOptions<S extends Schema = DynamicSchema, Prefix extends string = string> {
  /** Observed series value column (e.g. storage inventory, basis, or spread). */
  readonly value: FuturesNumKey<S>;
  /** Seasonal bucket column (e.g. ISO week number or calendar month). */
  readonly seasonKey: FuturesColKey<S>;
  /** Explicit deterministic total order (e.g. `"date"` or `[asc("date")]`). */
  readonly orderBy?: OrderSpec;
  /** Optional temporal column name used for ordering when `orderBy` is omitted. */
  readonly on?: FuturesTimeKey<S>;
  /** Optional additional partition key(s), e.g. `"symbol"` or `"hub"`. */
  readonly by?: FuturesColKey<S> | readonly FuturesColKey<S>[];
  /**
   * Number of strictly preceding seasonal observations in the trailing row window (default `5`, must be `>= 2`).
   * Assumes **1 observation per `(by, seasonKey)` per year** (e.g. monthly data with `seasonKey = month` or weekly
   * EIA storage with `seasonKey = iso_week`); aggregate daily panels to one row per seasonal bucket first.
   */
  readonly years?: number;
  /** Minimum prior seasonal observations required before emitting stats (default `min(2, years)`, must be `>= 2`). */
  readonly minPeriods?: number;
  /** Degrees of freedom for seasonal std (`1` sample default, or `0` population). */
  readonly ddof?: 0 | 1;
  /** Output column prefix (default `""`), emitting `<prefix>seasonal_mean`, `<prefix>seasonal_std`, `<prefix>seasonal_z`, and `<prefix>seasonal_pct`. */
  readonly prefix?: Prefix;
}

export interface CotIndexOptions<S extends Schema = DynamicSchema, Prefix extends string = string> {
  /** Reportable long open-interest position column. */
  readonly long: FuturesNumKey<S>;
  /** Reportable short open-interest position column. */
  readonly short: FuturesNumKey<S>;
  /** Total market open interest column. */
  readonly openInterest: FuturesNumKey<S>;
  /** Explicit deterministic total order (e.g. `"date"` or `[asc("date")]`). */
  readonly orderBy?: OrderSpec;
  /** Optional temporal column name used for ordering when `orderBy` is omitted. */
  readonly on?: FuturesTimeKey<S>;
  /** Optional partition key(s), e.g. `"market"` or `"symbol"`. */
  readonly by?: FuturesColKey<S> | readonly FuturesColKey<S>[];
  /** Trailing lookback window in weekly COT reports (default `156` ≈ 3 years, must be `>= 2`). */
  readonly rows?: number;
  /** Minimum reports required before emitting `<prefix>cot_index` (default `min(2, rows)`, must be `>= 2`). */
  readonly minPeriods?: number;
  /** Output column prefix (default `""`), emitting `<prefix>net_position`, `<prefix>net_pct_oi`, and `<prefix>cot_index`. */
  readonly prefix?: Prefix;
}

export interface FuturesNamespace {
  readonly rollYield: typeof rollYield;
  readonly convenienceYield: typeof convenienceYield;
  readonly calendarSpread: typeof calendarSpread;
  readonly futuresButterfly: typeof futuresButterfly;
  readonly curveButterfly: typeof curveButterfly;
  readonly continuousReturns: typeof continuousReturns;
  readonly futuresReturnDecomp: typeof futuresReturnDecomp;
  readonly panamaAdjust: typeof panamaAdjust;
  readonly crackSpread: typeof crackSpread;
  readonly soybeanCrush: typeof soybeanCrush;
  readonly oilshare: typeof oilshare;
  readonly cattleCrush: typeof cattleCrush;
  readonly sparkSpread: typeof sparkSpread;
  readonly darkSpread: typeof darkSpread;
  readonly sofrFutures: typeof sofrFutures;
  readonly treasuryBasis: typeof treasuryBasis;
  readonly cheapestToDeliver: typeof cheapestToDeliver;
  readonly physicalBasis: typeof physicalBasis;
  readonly seasonalZScore: typeof seasonalZScore;
  readonly cotIndex: typeof cotIndex;
}

// ---------------------------------------------------------------------------
// 1. Curve Economics & Storage (spec/financial-packs.md §5.1)
// ---------------------------------------------------------------------------

/**
 * Futures term-structure roll yield, calendar spread, and curve regime classifier:
 * - `annualizedRollYield`: `ln(frontPrice / backPrice) / dt` (`method: "log"`, default)
 *   or `(frontPrice / backPrice - 1) / dt` (`method: "simple"`). `NULL` when `dt <= 0` or prices `<= 0`.
 * - `calendarSpread`: `frontPrice - backPrice`.
 * - `regime`: `"backwardation"` (`front > back`), `"contango"` (`front < back`), `"flat"` (`front == back`), or `NULL`.
 */
export const rollYield: (opts: RollYieldOptions) => RollYieldResult = /* @__PURE__ */ takes(
  "futures.rollYield",
  "1 frontPrice backPrice dt method",
  (opts: RollYieldOptions): RollYieldResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.rollYield() takes an options record.");
    const front = asFloatExpr(opts.frontPrice, "frontPrice");
    const back = asFloatExpr(opts.backPrice, "backPrice");
    const dt = asFloatExpr(opts.dt, "dt");
    const method = opts.method ?? "log";
    if (method !== "log" && method !== "simple") {
      fail("E-TYPE", `futures.rollYield({ method }) must be "log" or "simple", got ${JSON.stringify(method)}.`);
    }

    const validPrices = front.gt(0).and(back.gt(0));
    const validRoll = validPrices.and(dt.gt(0));
    const safeBack = when([[back.gt(0), back]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
    const safeDt = when([[dt.gt(0), dt]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
    const ratio = front.div(safeBack) as unknown as FuturesFloatExpr;
    const safeRatio = when([[validPrices, ratio]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;

    const rawYield =
      method === "log"
        ? (safeRatio.ln().div(safeDt) as unknown as FuturesFloatExpr)
        : (ratio.sub(1).div(safeDt) as unknown as FuturesFloatExpr);

    const annualizedRollYield = when([[validRoll, rawYield]], null) as unknown as FuturesFloatExpr;
    const calendarSpreadExpr = when([[front.notNull().and(back.notNull()), front.sub(back)]], null) as unknown as FuturesFloatExpr;
    const regime = when(
      [
        [validPrices.and(front.gt(back)), lit("backwardation", t.String)],
        [validPrices.and(front.lt(back)), lit("contango", t.String)],
        [validPrices.and(front.eq(back)), lit("flat", t.String)],
      ],
      null,
    ) as unknown as Expr<TStr, true>;

    return Object.freeze({
      annualizedRollYield,
      calendarSpread: calendarSpreadExpr,
      regime,
    });
  },
);

/**
 * Implied annualized convenience yield from the cost-of-carry identity `F = S * exp((r + u - y_c) * T)`:
 * `y_c = rate + storageCost - ln(future / spot) / time` (default `storageCost = 0`).
 * Returns `NULL` when `time <= 0`, `spot <= 0`, or `future <= 0`.
 */
export const convenienceYield: (opts: ConvenienceYieldOptions) => FuturesFloatExpr = /* @__PURE__ */ takes(
  "futures.convenienceYield",
  "1 spot future rate storageCost time",
  (opts: ConvenienceYieldOptions): FuturesFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.convenienceYield() takes an options record.");
    const spot = asFloatExpr(opts.spot, "spot");
    const future = asFloatExpr(opts.future, "future");
    const rate = asFloatExpr(opts.rate, "rate");
    const storage =
      opts.storageCost !== undefined
        ? asFloatExpr(opts.storageCost, "storageCost")
        : (lit(0, t.Float64) as unknown as FuturesFloatExpr);
    const time = asFloatExpr(opts.time, "time");

    const valid = spot.gt(0).and(future.gt(0)).and(time.gt(0)).and(rate.notNull()).and(storage.notNull());
    const safeSpot = when([[spot.gt(0), spot]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
    const safeTime = when([[time.gt(0), time]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
    const safeRatio = when([[spot.gt(0).and(future.gt(0)), future.div(safeSpot)]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;

    const yc = rate.add(storage).sub(safeRatio.ln().div(safeTime)) as unknown as FuturesFloatExpr;
    return when([[valid, yc]], null) as unknown as FuturesFloatExpr;
  },
);

/**
 * Calendar spread between near and far contracts:
 * `nearPrice - farPrice` (default), or `(nearPrice - farPrice) / nearPrice` when `relative: true`
 * (`NULL` when `nearPrice == 0`).
 */
export const calendarSpread: (opts: CalendarSpreadOptions) => FuturesFloatExpr = /* @__PURE__ */ takes(
  "futures.calendarSpread",
  "1 nearPrice farPrice relative",
  (opts: CalendarSpreadOptions): FuturesFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.calendarSpread() takes an options record.");
    const near = asFloatExpr(opts.nearPrice, "nearPrice");
    const far = asFloatExpr(opts.farPrice, "farPrice");
    const relative = opts.relative ?? false;
    if (typeof relative !== "boolean") {
      fail("E-TYPE", `futures.calendarSpread({ relative }) must be a boolean, got ${String(relative)}.`);
    }
    if (!relative) return near.sub(far) as unknown as FuturesFloatExpr;
    const valid = near.notNull().and(far.notNull()).and(near.ne(0));
    const safeNear = when([[near.ne(0), near]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
    return when([[valid, near.sub(far).div(safeNear)]], null) as unknown as FuturesFloatExpr;
  },
);

/**
 * Three-contract futures curve butterfly (canonical futures-curve name; `curveButterfly` is an alias):
 * `frontWeight * front + bellyWeight * belly + backWeight * back`.
 * - `convention: "wings"` (default, CME futures-desk convention): defaults to `frontWeight = 1`, `bellyWeight = -2`, `backWeight = 1` (`front - 2 * belly + back`).
 * - `convention: "belly"` (rates-desk 2s5s10s convention, matching `qf.yieldButterfly`): defaults to `frontWeight = -1`, `bellyWeight = 2`, `backWeight = -1` (`2 * belly - (front + back)`).
 */
export const futuresButterfly: (opts: CurveButterflyOptions) => FuturesFloatExpr = /* @__PURE__ */ takes(
  "futures.futuresButterfly",
  "1 front belly back convention frontWeight bellyWeight backWeight",
  (opts: CurveButterflyOptions): FuturesFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.futuresButterfly() takes an options record.");
    const convention = opts.convention ?? "wings";
    if (convention !== "wings" && convention !== "belly") {
      fail("E-TYPE", `futures.futuresButterfly({ convention }) must be "wings" or "belly", got ${JSON.stringify(convention)}.`);
    }
    const front = asFloatExpr(opts.front, "front");
    const belly = asFloatExpr(opts.belly, "belly");
    const back = asFloatExpr(opts.back, "back");
    const [defF, defM, defB] = convention === "belly" ? [-1, 2, -1] : [1, -2, 1];
    const wf =
      opts.frontWeight !== undefined
        ? asFloatExpr(opts.frontWeight, "frontWeight")
        : (lit(defF, t.Float64) as unknown as FuturesFloatExpr);
    const wm =
      opts.bellyWeight !== undefined
        ? asFloatExpr(opts.bellyWeight, "bellyWeight")
        : (lit(defM, t.Float64) as unknown as FuturesFloatExpr);
    const wb =
      opts.backWeight !== undefined
        ? asFloatExpr(opts.backWeight, "backWeight")
        : (lit(defB, t.Float64) as unknown as FuturesFloatExpr);

    return wf.mul(front).add(wm.mul(belly)).add(wb.mul(back)) as unknown as FuturesFloatExpr;
  },
);

/**
 * Futures-curve butterfly spread (preferred domain-qualified alias: `futuresButterfly()`):
 * computes 3-leg `{ front, belly, back }` defaulting to `convention: "wings"` (`front - 2 * belly + back`),
 * or `convention: "belly"` (`2 * belly - (front + back)`). Note: `@chdf/chdf/packs/qf` also exports a rates-desk
 * `curveButterfly` (alias of `qf.yieldButterfly`) taking `{ short, belly, long }` and defaulting to `"belly"`.
 */
export const curveButterfly: (opts: CurveButterflyOptions) => FuturesFloatExpr = futuresButterfly;

// ---------------------------------------------------------------------------
// 2. Continuous Futures Stitching & Return Attribution (spec/financial-packs.md §5.2)
// ---------------------------------------------------------------------------

/**
 * Causal continuous futures return stitching and excess-return index builder:
 * - On non-roll bars (`contract == shift(contract, 1)`): `<prefix>return = close / shift(close, 1) - 1`.
 * - On roll bars (`contract != shift(contract, 1)`): uses `prevContractClose / shift(close, 1) - 1` when
 *   `prevContractClose` is provided (exact final return of the outgoing contract with zero roll-gap jump),
 *   or `0` when `prevContractClose` is omitted.
 * - Compounds causally into `<prefix>index_level = baseLevel * exp(cumSum(ln(1 + r_t)))` (default `baseLevel = 100`).
 *
 * Emits `<prefix>roll_flag`, `<prefix>return`, and `<prefix>index_level`.
 * Certified causal by `checkCausal().ok === true` with zero opaque nodes.
 */
export const continuousReturns: {
  <F extends FrameLike, const Prefix extends string = "">(
    frame: F,
    opts: ContinuousReturnsOptions<SchemaOfFrame<F>, Prefix>,
  ): SameFrame<F, ContinuousReturnsSchema<SchemaOfFrame<F>, Prefix>>;
  <S extends Schema = DynamicSchema, const Prefix extends string = "">(
    opts: ContinuousReturnsOptions<S, Prefix>,
  ): FrameFn<S, ContinuousReturnsSchema<S, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "futures.continuousReturns",
  "close contract orderBy on by prevContractClose baseLevel missingClose prefix",
  <
    S extends Schema = DynamicSchema,
    const Prefix extends string = "",
  >(opts: ContinuousReturnsOptions<S, Prefix>): FrameFn<S, ContinuousReturnsSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.continuousReturns() takes an options record.");
    const closeCol = ident(opts.close);
    const contractCol = ident(opts.contract);
    const prevContractCloseCol =
      opts.prevContractClose !== undefined ? ident(opts.prevContractClose) : undefined;
    const baseLevel = opts.baseLevel ?? 100;
    if (typeof baseLevel !== "number" || !Number.isFinite(baseLevel) || baseLevel <= 0) {
      fail("E-TYPE", `futures.continuousReturns({ baseLevel }) must be a positive finite number, got ${String(baseLevel)}.`);
    }
    const missingClose = opts.missingClose ?? "carry";
    if (missingClose !== "carry" && missingClose !== "skip") {
      fail("E-TYPE", `futures.continuousReturns({ missingClose }) must be "carry" or "skip", got ${JSON.stringify(missingClose)}.`);
    }
    const byList = byListOf(opts.by);
    if (opts.on !== undefined && opts.orderBy !== undefined) {
      fail("E-TYPE", "futures.continuousReturns() cannot specify both `on` and `orderBy`; pass one or the other.");
    }
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;
    const prefix = requirePrefix(opts.prefix, "futures.continuousReturns");
    const rollFlagCol = ident(`${prefix}roll_flag`);
    const returnCol = ident(`${prefix}return`);
    const indexCol = ident(`${prefix}index_level`);

    const sCleanClose = "__fut_cr_clean_close";
    const sCarriedClose = "__fut_cr_carried_close";
    const sPrevClose = "__fut_cr_prev_close";
    const sPrevContract = "__fut_cr_prev_contract";
    const sLogRet = "__fut_cr_log_ret";
    const sCumLog = "__fut_cr_cum_log";
    const sWipeout = "__fut_cr_wipeout";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "futures.continuousReturns");
      requireCol(frame, closeCol, { numeric: true, caller: "futures.continuousReturns", label: "close" });
      requireCol(frame, contractCol, { caller: "futures.continuousReturns", label: "contract" });
      if (prevContractCloseCol !== undefined) requireCol(frame, prevContractCloseCol, { numeric: true, caller: "futures.continuousReturns", label: "prevContractClose" });
      for (const c of byList) requireCol(frame, c, { caller: "futures.continuousReturns", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "futures.continuousReturns", label: "on" });
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const scope = {
        ...byScopeOf(opts.by),
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
      };
      const inheritedBy = opts.by !== undefined ? byList : (safeRoles(frame)?.roles.entityKeys ?? []);
      const carryBy = inheritedBy.includes(contractCol) ? inheritedBy : [...inheritedBy, contractCol];
      const lastOpts = orderSpec !== undefined ? { orderBy: orderSpec } : undefined;
      const carryScope = {
        by: carryBy,
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
      };

      const withClean = frame.untyped().assign((r) => ({
        [sCleanClose]: r[closeCol]!.cast(t.Float64).nanToNull(),
      }));

      const withPrev =
        missingClose === "carry"
          ? withClean
              .assign((r) => ({
                [sCarriedClose]: r[sCleanClose]!.cast(t.Float64).last(lastOpts as never).cum(carryScope as never),
              }))
              .assign((r) => ({
                [sPrevClose]: r[sCarriedClose]!.cast(t.Float64).shift(1, scope as never),
                [sPrevContract]: r[contractCol]!.shift(1, scope as never),
              }))
          : withClean.assign((r) => ({
              [sPrevClose]: r[sCleanClose]!.cast(t.Float64).shift(1, scope as never),
              [sPrevContract]: r[contractCol]!.shift(1, scope as never),
            }));

      const withIndex = withPrev
        .assign((r) => {
          const curClose = r[sCleanClose]!.cast(t.Float64);
          const prevClose = r[sPrevClose]!.cast(t.Float64);
          const curContract = r[contractCol]!;
          const prevContract = r[sPrevContract]!;
          const isRoll = when([[prevContract.notNull(), curContract.ne(prevContract)]], lit(false, t.Bool)).fillNull(false);
          const hasPrior = prevContract.notNull().and(prevClose.gt(0));
          const safePrevClose = when([[prevClose.gt(0), prevClose]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;

          const rollRet =
            prevContractCloseCol !== undefined
              ? (() => {
                  const outClose = r[prevContractCloseCol]!.cast(t.Float64).nanToNull();
                  return when([[hasPrior.and(outClose.notNull()), outClose.div(safePrevClose).sub(1)]], null);
                })()
              : lit(0, t.Float64);

          const sameRet = when([[hasPrior.and(curClose.notNull()), curClose.div(safePrevClose).sub(1)]], null);

          return {
            [rollFlagCol]: isRoll,
            [returnCol]: when(
              [
                [isRoll, rollRet],
                [prevContract.notNull(), sameRet],
              ],
              null,
            ),
          };
        })
        .assign((r) => {
          const ret = r[returnCol]!.cast(t.Float64);
          const onePlusR = ret.add(1);
          const validPos = ret.notNull().and(onePlusR.gt(0));
          const safeGross = when([[validPos, onePlusR]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
          return {
            [sLogRet]: safeGross.ln(),
            [sWipeout]: when([[ret.notNull().and(onePlusR.le(0)), lit(1, t.Int64)]], lit(0, t.Int64)),
          };
        })
        .assign((r) => ({
          [sCumLog]: r[sLogRet]!.cast(t.Float64).sum().cum(scope as never),
          [sWipeout]: r[sWipeout]!.cast(t.Int64).sum().cum(scope as never),
        }))
        .assign((r) => {
          const cumLog = r[sCumLog]!.cast(t.Float64);
          const wiped = r[sWipeout]!.cast(t.Int64).gt(0);
          return {
            [indexCol]: when([[wiped, lit(0, t.Float64)]], lit(baseLevel, t.Float64).mul(cumLog.exp())),
          };
        });

      const dropped =
        missingClose === "carry"
          ? withIndex.drop(sCleanClose, sCarriedClose, sPrevClose, sPrevContract, sLogRet, sCumLog, sWipeout)
          : withIndex.drop(sCleanClose, sPrevClose, sPrevContract, sLogRet, sCumLog, sWipeout);

      return withOptionalRoles(dropped, {
        measures: Object.freeze([
          Object.freeze([indexCol, nonAdditiveRole("Continuous futures total-return index level cannot be summed across bars.")] as const),
        ]),
      }).typed<ContinuousReturnsSchema<S, Prefix>>();
    }) as FrameFn<S, ContinuousReturnsSchema<S, Prefix>>;
  },
);

/**
 * Futures total return decomposition into spot, roll, collateral, excess, and total returns:
 * - `"additive"` (default): `excessReturn = spotReturn + rollReturn`, `totalReturn = excessReturn + collateralReturn`.
 * - `"multiplicative"`: `excessReturn = (1 + spotReturn) * (1 + rollReturn) - 1`,
 *   `totalReturn = (1 + excessReturn) * (1 + collateralReturn) - 1`.
 */
export const futuresReturnDecomp: (opts: FuturesReturnDecompOptions) => FuturesReturnDecompResult = /* @__PURE__ */ takes(
  "futures.futuresReturnDecomp",
  "1 spotReturn rollReturn collateralReturn compounding",
  (opts: FuturesReturnDecompOptions): FuturesReturnDecompResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.futuresReturnDecomp() takes an options record.");
    const spotReturn = asFloatExpr(opts.spotReturn, "spotReturn");
    const rollReturn = asFloatExpr(opts.rollReturn, "rollReturn");
    const collateralReturn =
      opts.collateralReturn !== undefined
        ? asFloatExpr(opts.collateralReturn, "collateralReturn")
        : (lit(0, t.Float64) as unknown as FuturesFloatExpr);
    const compounding = opts.compounding ?? "additive";
    if (compounding !== "additive" && compounding !== "multiplicative") {
      fail("E-TYPE", `futures.futuresReturnDecomp({ compounding }) must be "additive" or "multiplicative", got ${JSON.stringify(compounding)}.`);
    }

    const excessReturn =
      compounding === "additive"
        ? (spotReturn.add(rollReturn) as unknown as FuturesFloatExpr)
        : (spotReturn.add(1).mul(rollReturn.add(1)).sub(1) as unknown as FuturesFloatExpr);
    const totalReturn =
      compounding === "additive"
        ? (excessReturn.add(collateralReturn) as unknown as FuturesFloatExpr)
        : (excessReturn.add(1).mul(collateralReturn.add(1)).sub(1) as unknown as FuturesFloatExpr);

    return Object.freeze({
      spotReturn,
      rollReturn,
      collateralReturn,
      excessReturn,
      totalReturn,
    });
  },
);

/**
 * **NON-CAUSAL display / charting adjustment only (backward Panama additive shift).**
 *
 * Computes the roll gap `close - prevContractClose` on each contract roll bar (`contract != shift(contract, 1)`)
 * and shifts historical bars by the cumulative future roll gaps (`total_gap - cum_gap_up_to_t`) so the latest
 * contract remains at its raw market price while historical bars connect smoothly without roll jumps.
 *
 * WARNING: Backward Panama adjustment incorporates future roll gaps (`over()`), so it is **deliberately
 * non-causal** and flagged by `checkCausal()`. Use solely for charting and visual inspection — never as
 * a causal backtest signal or return series (use `continuousReturns()` for causal backtests).
 */
export const panamaAdjust: {
  <F extends FrameLike, const As extends string = "panama_close">(
    frame: F,
    opts: PanamaAdjustOptions<SchemaOfFrame<F>, As>,
  ): SameFrame<F, PanamaAdjustSchema<SchemaOfFrame<F>, As>>;
  <S extends Schema = DynamicSchema, const As extends string = "panama_close">(
    opts: PanamaAdjustOptions<S, As>,
  ): FrameFn<S, PanamaAdjustSchema<S, As>>;
} = /* @__PURE__ */ dualFrame(
  "futures.panamaAdjust",
  "close contract prevContractClose orderBy on by as",
  <
    S extends Schema = DynamicSchema,
    const As extends string = "panama_close",
  >(opts: PanamaAdjustOptions<S, As>): FrameFn<S, PanamaAdjustSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.panamaAdjust() takes an options record.");
    const closeCol = ident(opts.close);
    const contractCol = ident(opts.contract);
    const prevContractCloseCol = ident(opts.prevContractClose);
    const byList = byListOf(opts.by);
    if (opts.on !== undefined && opts.orderBy !== undefined) {
      fail("E-TYPE", "futures.panamaAdjust() cannot specify both `on` and `orderBy`; pass one or the other.");
    }
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;
    const outCol = ident(opts.as ?? "panama_close");

    const sPrevContract = "__fut_pa_prev_contract";
    const sRollGap = "__fut_pa_roll_gap";
    const sMissingRoll = "__fut_pa_missing_roll";
    const sCumGap = "__fut_pa_cum_gap";
    const sTotalGap = "__fut_pa_total_gap";
    const sCumMissing = "__fut_pa_cum_missing";
    const sTotalMissing = "__fut_pa_total_missing";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "futures.panamaAdjust");
      requireCol(frame, closeCol, { numeric: true, caller: "futures.panamaAdjust", label: "close" });
      requireCol(frame, contractCol, { caller: "futures.panamaAdjust", label: "contract" });
      requireCol(frame, prevContractCloseCol, { numeric: true, caller: "futures.panamaAdjust", label: "prevContractClose" });
      for (const c of byList) requireCol(frame, c, { caller: "futures.panamaAdjust", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "futures.panamaAdjust", label: "on" });
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const scope = {
        ...byScopeOf(opts.by),
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
      };
      const overBy = opts.by !== undefined ? byList : (safeRoles(frame)?.roles.entityKeys ?? []);
      const overOpts = overBy.length > 0 ? { by: overBy } : {};

      const out = frame
        .untyped()
        .assign((r) => ({
          [sPrevContract]: r[contractCol]!.shift(1, scope as never),
        }))
        .assign((r) => {
          const curClose = r[closeCol]!.cast(t.Float64).nanToNull();
          const outClose = r[prevContractCloseCol]!.cast(t.Float64).nanToNull();
          const curContract = r[contractCol]!;
          const prevContract = r[sPrevContract]!;
          const isRoll = prevContract.notNull().and(curContract.ne(prevContract));
          const validRoll = isRoll.and(curClose.notNull()).and(outClose.notNull());
          const missingRoll = isRoll.and(curClose.isNull().or(outClose.isNull()));
          return {
            [sRollGap]: when([[validRoll, curClose.sub(outClose)]], lit(0, t.Float64)),
            [sMissingRoll]: when([[missingRoll, lit(1, t.Int32)]], lit(0, t.Int32)),
          };
        })
        .assign((r) => ({
          [sCumGap]: r[sRollGap]!.cast(t.Float64).sum().cum(scope as never),
          [sTotalGap]: r[sRollGap]!.cast(t.Float64).sum().over(overOpts as never),
          [sCumMissing]: r[sMissingRoll]!.cast(t.Int32).sum().cum(scope as never),
          [sTotalMissing]: r[sMissingRoll]!.cast(t.Int32).sum().over(overOpts as never),
        }))
        .assign((r) => {
          const curClose = r[closeCol]!.cast(t.Float64).nanToNull();
          const futureGap = r[sTotalGap]!.cast(t.Float64).sub(r[sCumGap]!.cast(t.Float64));
          const noFutureMissing = r[sTotalMissing]!.cast(t.Int64).eq(r[sCumMissing]!.cast(t.Int64));
          return {
            [outCol]: when([[curClose.notNull().and(noFutureMissing), curClose.add(futureGap)]], null),
          };
        })
        .drop(sPrevContract, sRollGap, sMissingRoll, sCumGap, sTotalGap, sCumMissing, sTotalMissing);
      return withOptionalRoles(out, {
        assumptions: Object.freeze([
          "futures.panamaAdjust: backward additive roll shift uses future roll gaps (non-causal display series)",
        ]),
        measures: Object.freeze([
          Object.freeze([outCol, nonAdditiveRole("Panama-adjusted futures price cannot be summed across bars.")] as const),
        ]),
      }).typed<PanamaAdjustSchema<S, As>>();
    }) as FrameFn<S, PanamaAdjustSchema<S, As>>;
  },
);

// ---------------------------------------------------------------------------
// 3. CME Commodity Product Spreads (spec/financial-packs.md §5.3)
// ---------------------------------------------------------------------------

/**
 * Refinery gross margin crack spread in $/bbl (converting $/gal refined product quotes by `gallonsPerBarrel`, default `42`):
 * - `"3:2:1"`: `((2 * 42 * gasoline + 42 * distillate) / 3) - crude`
 * - `"5:3:2"`: `((3 * 42 * gasoline + 2 * 42 * distillate) / 5) - crude`
 * - `"1:1"`: `42 * product - crude`
 * - Custom ratios: `((gasRatio * gpb * gasoline + distRatio * gpb * distillate) / crudeRatio) - crude` (`NULL` if `crudeRatio <= 0`).
 */
export const crackSpread: (opts: CrackSpreadOptions) => FuturesFloatExpr = /* @__PURE__ */ takes(
  "futures.crackSpread",
  "1 preset crude gasoline distillate product crudeRatio gasRatio distRatio gallonsPerBarrel",
  (opts: CrackSpreadOptions): FuturesFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.crackSpread() takes an options record.");
    const crude = asFloatExpr(opts.crude, "crude");
    const gpb =
      opts.gallonsPerBarrel !== undefined
        ? asFloatExpr(opts.gallonsPerBarrel, "gallonsPerBarrel")
        : (lit(42, t.Float64) as unknown as FuturesFloatExpr);

    if (opts.preset !== undefined) {
      if (opts.preset === "1:1") {
        const prodInput = opts.product ?? opts.gasoline ?? opts.distillate;
        if (prodInput === undefined) {
          fail("E-TYPE", 'futures.crackSpread({ preset: "1:1" }) requires product (or gasoline/distillate).');
        }
        const prod = asFloatExpr(prodInput, "product");
        return prod.mul(gpb).sub(crude) as unknown as FuturesFloatExpr;
      }
      if (opts.preset === "3:2:1" || opts.preset === "5:3:2") {
        if (opts.gasoline === undefined || opts.distillate === undefined) {
          fail("E-TYPE", `futures.crackSpread({ preset: ${JSON.stringify(opts.preset)} }) requires both gasoline and distillate.`);
        }
        const gas = asFloatExpr(opts.gasoline, "gasoline");
        const dist = asFloatExpr(opts.distillate, "distillate");
        const [gasR, distR, crudeR] = opts.preset === "3:2:1" ? [2, 1, 3] : [3, 2, 5];
        return gas.mul(gpb).mul(gasR).add(dist.mul(gpb).mul(distR)).div(crudeR).sub(crude) as unknown as FuturesFloatExpr;
      }
      fail("E-TYPE", `futures.crackSpread({ preset }) must be "3:2:1", "5:3:2", or "1:1", got ${JSON.stringify(opts.preset)}.`);
    }

    const custom = opts as CrackSpreadCustomOptions;
    if (
      custom.gasoline === undefined ||
      custom.distillate === undefined ||
      custom.crudeRatio === undefined ||
      custom.gasRatio === undefined ||
      custom.distRatio === undefined
    ) {
      fail("E-TYPE", "futures.crackSpread() without preset requires gasoline, distillate, crudeRatio, gasRatio, and distRatio.");
    }
    const gas = asFloatExpr(custom.gasoline, "gasoline");
    const dist = asFloatExpr(custom.distillate, "distillate");
    const crudeR = asFloatExpr(custom.crudeRatio, "crudeRatio");
    const gasR = asFloatExpr(custom.gasRatio, "gasRatio");
    const distR = asFloatExpr(custom.distRatio, "distRatio");

    const valid = crudeR.gt(0).and(crude.notNull()).and(gas.notNull()).and(dist.notNull()).and(gasR.notNull()).and(distR.notNull()).and(gpb.notNull());
    const safeCrudeR = when([[crudeR.gt(0), crudeR]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
    const gross = gasR.mul(gpb).mul(gas).add(distR.mul(gpb).mul(dist)).div(safeCrudeR).sub(crude) as unknown as FuturesFloatExpr;
    return when([[valid, gross]], null) as unknown as FuturesFloatExpr;
  },
);

function oilFactorExpr(oilYieldLb: FuturesFloatExpr, oilUnits: "cents_per_lb" | "dollars_per_lb"): FuturesFloatExpr {
  return oilUnits === "cents_per_lb" ? (oilYieldLb.div(100) as unknown as FuturesFloatExpr) : oilYieldLb;
}

/**
 * CME Board Soybean Crush margin in $/bu:
 * `((mealYieldLb / 2000) * meal) + (oilFactor * oil) - beanCost`
 * where `beanCost = beans` (`"dollars_per_bu"`, default) or `beans / 100` (`"cents_per_bu"` for raw CME `ZS` quotes),
 * and `oilFactor = oilYieldLb / 100` for `"cents_per_lb"` (default: `0.022 * meal + 0.11 * oil - beanCost`)
 * or `oilYieldLb` (`11`) for `"dollars_per_lb"`.
 */
export const soybeanCrush: (opts: SoybeanCrushOptions) => FuturesFloatExpr = /* @__PURE__ */ takes(
  "futures.soybeanCrush",
  "1 beans meal oil beanUnits oilUnits mealYieldLb oilYieldLb",
  (opts: SoybeanCrushOptions): FuturesFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.soybeanCrush() takes an options record.");
    const beans = asFloatExpr(opts.beans, "beans");
    const meal = asFloatExpr(opts.meal, "meal");
    const oil = asFloatExpr(opts.oil, "oil");
    const beanUnits = opts.beanUnits ?? "dollars_per_bu";
    if (beanUnits !== "dollars_per_bu" && beanUnits !== "cents_per_bu") {
      fail("E-TYPE", `futures.soybeanCrush({ beanUnits }) must be "dollars_per_bu" or "cents_per_bu", got ${JSON.stringify(beanUnits)}.`);
    }
    const oilUnits = opts.oilUnits ?? "cents_per_lb";
    if (oilUnits !== "cents_per_lb" && oilUnits !== "dollars_per_lb") {
      fail("E-TYPE", `futures.soybeanCrush({ oilUnits }) must be "cents_per_lb" or "dollars_per_lb", got ${JSON.stringify(oilUnits)}.`);
    }
    const mealYield =
      opts.mealYieldLb !== undefined
        ? asFloatExpr(opts.mealYieldLb, "mealYieldLb")
        : (lit(44, t.Float64) as unknown as FuturesFloatExpr);
    const oilYield =
      opts.oilYieldLb !== undefined
        ? asFloatExpr(opts.oilYieldLb, "oilYieldLb")
        : (lit(11, t.Float64) as unknown as FuturesFloatExpr);

    const mealRev = mealYield.div(2000).mul(meal) as unknown as FuturesFloatExpr;
    const oilRev = oilFactorExpr(oilYield, oilUnits).mul(oil) as unknown as FuturesFloatExpr;
    const beanCost = beanUnits === "cents_per_bu" ? (beans.div(100) as unknown as FuturesFloatExpr) : beans;
    return mealRev.add(oilRev).sub(beanCost) as unknown as FuturesFloatExpr;
  },
);

/**
 * Nonlinear soybean oilshare (oil's share of total crush product revenue):
 * `oilRev / (oilRev + mealRev)` (`NULL` when `oilRev + mealRev <= 0`).
 */
export const oilshare: (opts: OilshareOptions) => FuturesFloatExpr = /* @__PURE__ */ takes(
  "futures.oilshare",
  "1 meal oil oilUnits mealYieldLb oilYieldLb",
  (opts: OilshareOptions): FuturesFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.oilshare() takes an options record.");
    const meal = asFloatExpr(opts.meal, "meal");
    const oil = asFloatExpr(opts.oil, "oil");
    const oilUnits = opts.oilUnits ?? "cents_per_lb";
    if (oilUnits !== "cents_per_lb" && oilUnits !== "dollars_per_lb") {
      fail("E-TYPE", `futures.oilshare({ oilUnits }) must be "cents_per_lb" or "dollars_per_lb", got ${JSON.stringify(oilUnits)}.`);
    }
    const mealYield =
      opts.mealYieldLb !== undefined
        ? asFloatExpr(opts.mealYieldLb, "mealYieldLb")
        : (lit(44, t.Float64) as unknown as FuturesFloatExpr);
    const oilYield =
      opts.oilYieldLb !== undefined
        ? asFloatExpr(opts.oilYieldLb, "oilYieldLb")
        : (lit(11, t.Float64) as unknown as FuturesFloatExpr);

    const mealRev = mealYield.div(2000).mul(meal) as unknown as FuturesFloatExpr;
    const oilRev = oilFactorExpr(oilYield, oilUnits).mul(oil) as unknown as FuturesFloatExpr;
    const totalRev = oilRev.add(mealRev) as unknown as FuturesFloatExpr;
    const valid = totalRev.gt(0).and(oilRev.notNull()).and(mealRev.notNull());
    const safeTotal = when([[totalRev.gt(0), totalRev]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
    return when([[valid, oilRev.div(safeTotal)]], null) as unknown as FuturesFloatExpr;
  },
);

/**
 * Cattle feeding crush margin in $/head (CME standard defaults: 1,250 lb live steer − 750 lb feeder steer − 50 bu corn):
 * `liveScale * liveCattle - feederScale * feederCattle - cornBushels * cornCost`.
 * - `"dollars_per_cwt"` ($/100 lb, default) and `"cents_per_lb"` convert to $/head with `weightLb / 100`.
 * - `"dollars_per_lb"` converts with `weightLb`.
 * - `cornUnits: "dollars_per_bu"` (default) uses `corn`, while `"cents_per_bu"` divides `corn` by `100` for raw CME `ZC` quotes.
 */
export const cattleCrush: (opts: CattleCrushOptions) => FuturesFloatExpr = /* @__PURE__ */ takes(
  "futures.cattleCrush",
  "1 liveCattle feederCattle corn liveWeightLb feederWeightLb cornBushels cattleUnits cornUnits",
  (opts: CattleCrushOptions): FuturesFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.cattleCrush() takes an options record.");
    const live = asFloatExpr(opts.liveCattle, "liveCattle");
    const feeder = asFloatExpr(opts.feederCattle, "feederCattle");
    const corn = asFloatExpr(opts.corn, "corn");
    const cattleUnits = opts.cattleUnits ?? "dollars_per_cwt";
    if (cattleUnits !== "dollars_per_cwt" && cattleUnits !== "cents_per_lb" && cattleUnits !== "dollars_per_lb") {
      fail(
        "E-TYPE",
        `futures.cattleCrush({ cattleUnits }) must be "dollars_per_cwt", "cents_per_lb", or "dollars_per_lb", got ${JSON.stringify(cattleUnits)}.`,
      );
    }
    const cornUnits = opts.cornUnits ?? "dollars_per_bu";
    if (cornUnits !== "dollars_per_bu" && cornUnits !== "cents_per_bu") {
      fail("E-TYPE", `futures.cattleCrush({ cornUnits }) must be "dollars_per_bu" or "cents_per_bu", got ${JSON.stringify(cornUnits)}.`);
    }
    const liveWt =
      opts.liveWeightLb !== undefined
        ? asFloatExpr(opts.liveWeightLb, "liveWeightLb")
        : (lit(1250, t.Float64) as unknown as FuturesFloatExpr);
    const feederWt =
      opts.feederWeightLb !== undefined
        ? asFloatExpr(opts.feederWeightLb, "feederWeightLb")
        : (lit(750, t.Float64) as unknown as FuturesFloatExpr);
    const cornBu =
      opts.cornBushels !== undefined
        ? asFloatExpr(opts.cornBushels, "cornBushels")
        : (lit(50, t.Float64) as unknown as FuturesFloatExpr);

    const liveRev = (cattleUnits === "dollars_per_lb" ? liveWt.mul(live) : liveWt.div(100).mul(live)) as unknown as FuturesFloatExpr;
    const feederCost = (
      cattleUnits === "dollars_per_lb" ? feederWt.mul(feeder) : feederWt.div(100).mul(feeder)
    ) as unknown as FuturesFloatExpr;
    const cornPrice = cornUnits === "cents_per_bu" ? (corn.div(100) as unknown as FuturesFloatExpr) : corn;
    return liveRev.sub(feederCost).sub(cornBu.mul(cornPrice)) as unknown as FuturesFloatExpr;
  },
);

/**
 * Gas-fired power generation spark spread in $/MWh: `power - heatRate * gas` (default `heatRate = 7.0` MMBtu/MWh).
 */
export const sparkSpread: (opts: SparkSpreadOptions) => FuturesFloatExpr = /* @__PURE__ */ takes(
  "futures.sparkSpread",
  "1 power gas heatRate",
  (opts: SparkSpreadOptions): FuturesFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.sparkSpread() takes an options record.");
    const power = asFloatExpr(opts.power, "power");
    const gas = asFloatExpr(opts.gas, "gas");
    const heatRate =
      opts.heatRate !== undefined
        ? asFloatExpr(opts.heatRate, "heatRate")
        : (lit(7.0, t.Float64) as unknown as FuturesFloatExpr);
    return power.sub(heatRate.mul(gas)) as unknown as FuturesFloatExpr;
  },
);

/**
 * Coal-fired power generation (clean) dark spread in $/MWh:
 * `power - heatRate * coal - emissionFactor * carbon`
 * (defaults: `heatRate = 9.0`, `carbon = 0`, `emissionFactor = 0`).
 */
export const darkSpread: (opts: DarkSpreadOptions) => FuturesFloatExpr = /* @__PURE__ */ takes(
  "futures.darkSpread",
  "1 power coal heatRate carbon emissionFactor",
  (opts: DarkSpreadOptions): FuturesFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.darkSpread() takes an options record.");
    const power = asFloatExpr(opts.power, "power");
    const coal = asFloatExpr(opts.coal, "coal");
    const heatRate =
      opts.heatRate !== undefined
        ? asFloatExpr(opts.heatRate, "heatRate")
        : (lit(9.0, t.Float64) as unknown as FuturesFloatExpr);
    const carbon =
      opts.carbon !== undefined
        ? asFloatExpr(opts.carbon, "carbon")
        : (lit(0, t.Float64) as unknown as FuturesFloatExpr);
    const emissionFactor =
      opts.emissionFactor !== undefined
        ? asFloatExpr(opts.emissionFactor, "emissionFactor")
        : (lit(0, t.Float64) as unknown as FuturesFloatExpr);

    return power.sub(heatRate.mul(coal)).sub(emissionFactor.mul(carbon)) as unknown as FuturesFloatExpr;
  },
);

// ---------------------------------------------------------------------------
// 4. CME Rates & Treasury Futures (spec/financial-packs.md §5.4)
// ---------------------------------------------------------------------------

/**
 * CME SOFR futures analytics (`SR3` 3-month default with DV01 = $25, or `SR1` 1-month with DV01 = $41.67):
 * - `impliedRate = (100 - price) / 100`
 * - `dv01 = 25` (`SR3`) or `41.67` (`SR1`)
 * - `convexityAdjustment` (when `rateVol`, `t1`, `t2` are supplied, else `0`; `NULL` if `rateVol < 0`, `t1 < 0`, or `t2 < t1`):
 *   - `"in_arrears"` (default, compounded SOFR `SR3`/`SR1`): `0.5 * rateVol^2 * (t1 * t2 + (t2 - t1)^2 / 3)`
 *   - `"forward"` (forward-looking / Eurodollar): `0.5 * rateVol^2 * t1 * t2`
 * - `impliedForwardRate = impliedRate - convexityAdjustment`.
 */
export const sofrFutures: (opts: SofrFuturesOptions) => SofrFuturesResult = /* @__PURE__ */ takes(
  "futures.sofrFutures",
  "1 price contract rateVol t1 t2 compounding",
  (opts: SofrFuturesOptions): SofrFuturesResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.sofrFutures() takes an options record.");
    const price = asFloatExpr(opts.price, "price");
    const contract = opts.contract ?? "SR3";
    if (contract !== "SR3" && contract !== "SR1") {
      fail("E-TYPE", `futures.sofrFutures({ contract }) must be "SR3" or "SR1", got ${JSON.stringify(contract)}.`);
    }
    const compounding = opts.compounding ?? "in_arrears";
    if (compounding !== "in_arrears" && compounding !== "forward") {
      fail("E-TYPE", `futures.sofrFutures({ compounding }) must be "in_arrears" or "forward", got ${JSON.stringify(compounding)}.`);
    }

    const hasVol = opts.rateVol !== undefined;
    const hasT1 = opts.t1 !== undefined;
    const hasT2 = opts.t2 !== undefined;
    const convCount = Number(hasVol) + Number(hasT1) + Number(hasT2);
    if (convCount !== 0 && convCount !== 3) {
      fail("E-TYPE", "futures.sofrFutures() requires all three of rateVol, t1, and t2 when computing convexityAdjustment.");
    }

    const impliedRate = lit(100, t.Float64).sub(price).div(100) as unknown as FuturesFloatExpr;
    const dv01 = lit(contract === "SR1" ? 41.67 : 25, t.Float64) as unknown as FuturesFloatExpr;

    let convexityAdjustment: FuturesFloatExpr;
    if (convCount === 3) {
      const vol = asFloatExpr(opts.rateVol!, "rateVol");
      const t1 = asFloatExpr(opts.t1!, "t1");
      const t2 = asFloatExpr(opts.t2!, "t2");
      const valid = vol.ge(0).and(t1.ge(0)).and(t2.ge(0)).and(t2.ge(t1));
      const factor =
        compounding === "in_arrears"
          ? (t1.mul(t2).add(t2.sub(t1).pow(2).div(3)) as unknown as FuturesFloatExpr)
          : (t1.mul(t2) as unknown as FuturesFloatExpr);
      convexityAdjustment = when([[valid, vol.pow(2).mul(factor).mul(0.5)]], null) as unknown as FuturesFloatExpr;
    } else {
      convexityAdjustment = lit(0, t.Float64) as unknown as FuturesFloatExpr;
    }

    const impliedForwardRate = impliedRate.sub(convexityAdjustment) as unknown as FuturesFloatExpr;

    return Object.freeze({
      impliedRate,
      dv01,
      convexityAdjustment,
      impliedForwardRate,
    });
  },
);

/**
 * CME Treasury futures cash-vs-futures delivery basis analytics:
 * - `invoicePrice = futuresPrice * conversionFactor + accruedDelivery`
 * - `dirtyPrice = cleanPrice + accruedSettle`
 * - `grossBasis = cleanPrice - futuresPrice * conversionFactor`
 * - `carry = (accruedDelivery - accruedSettle + interimCoupon * (1 + repoRate * d_c / B)) - dirtyPrice * repoRate * (D / B)`
 * - `impliedRepoRate = (invoicePrice + interimCoupon - dirtyPrice) / (dirtyPrice * (D / B) - interimCoupon * (d_c / B))`
 *   (where `d_c = daysFromCouponToDelivery`, default `0`, satisfies `netBasis == 0` identically when `repoRate == impliedRepoRate`)
 * - `netBasis = grossBasis - carry`
 * - `futuresDv01 = bondDv01 / conversionFactor` (when `bondDv01` is provided)
 *
 * Returns `NULL` when `daysToDelivery <= 0`, `dirtyPrice <= 0`, `conversionFactor <= 0`, `dayCountBasis <= 0`,
 * `daysFromCouponToDelivery < 0`, `daysFromCouponToDelivery > daysToDelivery`, or the IRR denominator is `<= 0`.
 */
export const treasuryBasis: (opts: TreasuryBasisOptions) => TreasuryBasisResult = /* @__PURE__ */ takes(
  "futures.treasuryBasis",
  "1 cleanPrice futuresPrice conversionFactor accruedSettle accruedDelivery interimCoupon daysFromCouponToDelivery daysToDelivery repoRate bondDv01 dayCountBasis",
  (opts: TreasuryBasisOptions): TreasuryBasisResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.treasuryBasis() takes an options record.");
    const clean = asFloatExpr(opts.cleanPrice, "cleanPrice");
    const fut = asFloatExpr(opts.futuresPrice, "futuresPrice");
    const cf = asFloatExpr(opts.conversionFactor, "conversionFactor");
    const ai0 =
      opts.accruedSettle !== undefined
        ? asFloatExpr(opts.accruedSettle, "accruedSettle")
        : (lit(0, t.Float64) as unknown as FuturesFloatExpr);
    const ai1 =
      opts.accruedDelivery !== undefined
        ? asFloatExpr(opts.accruedDelivery, "accruedDelivery")
        : (lit(0, t.Float64) as unknown as FuturesFloatExpr);
    const coupon =
      opts.interimCoupon !== undefined
        ? asFloatExpr(opts.interimCoupon, "interimCoupon")
        : (lit(0, t.Float64) as unknown as FuturesFloatExpr);
    const hasDc = opts.daysFromCouponToDelivery !== undefined;
    const dc = hasDc
      ? asFloatExpr(opts.daysFromCouponToDelivery!, "daysFromCouponToDelivery")
      : (lit(0, t.Float64) as unknown as FuturesFloatExpr);
    const days = asFloatExpr(opts.daysToDelivery, "daysToDelivery");
    const repo = asFloatExpr(opts.repoRate, "repoRate");
    const basis =
      opts.dayCountBasis !== undefined
        ? asFloatExpr(opts.dayCountBasis, "dayCountBasis")
        : (lit(360, t.Float64) as unknown as FuturesFloatExpr);

    const dirtyInner = clean.add(ai0) as unknown as FuturesFloatExpr;
    const invoiceInner = fut.mul(cf).add(ai1) as unknown as FuturesFloatExpr;
    const grossInner = clean.sub(fut.mul(cf)) as unknown as FuturesFloatExpr;

    const validCf = cf.gt(0);
    const validDc = hasDc ? dc.ge(0).and(dc.le(days)) : lit(true, t.Bool);
    const validDelivery = validCf.and(days.gt(0)).and(dirtyInner.gt(0)).and(basis.gt(0)).and(validDc);
    const safeDirty = when([[dirtyInner.gt(0), dirtyInner]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
    const safeDays = when([[days.gt(0), days]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
    const safeBasis = when([[basis.gt(0), basis]], lit(360, t.Float64)) as unknown as FuturesFloatExpr;
    const safeCf = when([[cf.gt(0), cf]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;

    let irrInner: FuturesFloatExpr;
    let irrValid = validDelivery.and(fut.notNull()).and(ai1.notNull()).and(coupon.notNull());
    let carryInner: FuturesFloatExpr;
    if (hasDc) {
      const irrDenom = dirtyInner.mul(safeDays.div(safeBasis)).sub(coupon.mul(dc.div(safeBasis))) as unknown as FuturesFloatExpr;
      const safeIrrDenom = when([[irrDenom.gt(0), irrDenom]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
      irrInner = invoiceInner.add(coupon).sub(dirtyInner).div(safeIrrDenom) as unknown as FuturesFloatExpr;
      irrValid = irrValid.and(dc.notNull()).and(irrDenom.gt(0));
      carryInner = ai1
        .sub(ai0)
        .add(coupon.mul(lit(1, t.Float64).add(repo.mul(dc).div(safeBasis))))
        .sub(dirtyInner.mul(repo).mul(safeDays.div(safeBasis))) as unknown as FuturesFloatExpr;
    } else {
      irrInner = invoiceInner.add(coupon).sub(dirtyInner).div(safeDirty).mul(safeBasis.div(safeDays)) as unknown as FuturesFloatExpr;
      carryInner = ai1.sub(ai0).add(coupon).sub(dirtyInner.mul(repo).mul(safeDays.div(safeBasis))) as unknown as FuturesFloatExpr;
    }
    const netInner = grossInner.sub(carryInner) as unknown as FuturesFloatExpr;

    const invoicePrice = when([[validCf.and(fut.notNull()).and(ai1.notNull()), invoiceInner]], null) as unknown as FuturesFloatExpr;
    const dirtyPrice = dirtyInner;
    const grossBasis = when([[validCf.and(clean.notNull()).and(fut.notNull()), grossInner]], null) as unknown as FuturesFloatExpr;
    const impliedRepoRate = when([[irrValid, irrInner]], null) as unknown as FuturesFloatExpr;
    const carryValid = validDelivery.and(ai1.notNull()).and(coupon.notNull()).and(repo.notNull()).and(hasDc ? dc.notNull() : lit(true, t.Bool));
    const carry = when([[carryValid, carryInner]], null) as unknown as FuturesFloatExpr;
    const netBasis = when([[carryValid.and(fut.notNull()), netInner]], null) as unknown as FuturesFloatExpr;

    if (opts.bondDv01 === undefined) {
      return Object.freeze({
        invoicePrice,
        dirtyPrice,
        grossBasis,
        impliedRepoRate,
        carry,
        netBasis,
      });
    }

    const bDv01 = asFloatExpr(opts.bondDv01, "bondDv01");
    const futuresDv01 = when([[validCf.and(bDv01.notNull()), bDv01.div(safeCf)]], null) as unknown as FuturesFloatExpr;
    return Object.freeze({
      invoicePrice,
      dirtyPrice,
      grossBasis,
      impliedRepoRate,
      carry,
      netBasis,
      futuresDv01,
    });
  },
);

/**
 * Selects the Cheapest-to-Deliver (CTD) Treasury bond per `(contract, date?)` delivery basket:
 * computes `treasuryBasis()` columns (`invoice_price`, `dirty_price`, `gross_basis`, `implied_repo_rate`,
 * `carry`, `net_basis`, and `futures_dv01` when `bondDv01` is provided), ranks deterministically with `rowNumber()`
 * by `desc(implied_repo_rate), asc(bondId)` (default `"max_irr"`) or `asc(net_basis), asc(bondId)` (`"min_net_basis"`),
 * retains strictly one CTD row (`rowNumber == 1`) per partition, and declares output uniqueness on `(contract, date?)`
 * so downstream ordered operators (such as `qf.drawdown`) compose with zero `E-ORDER` errors.
 */
export const cheapestToDeliver: {
  <F extends FrameLike, const Dv01 extends FuturesNumKey<SchemaOfFrame<F>> | undefined = undefined>(
    frame: F,
    opts: CheapestToDeliverOptions<SchemaOfFrame<F>, Dv01>,
  ): SameFrame<F, CheapestToDeliverSchema<SchemaOfFrame<F>, Dv01>>;
  <S extends Schema = DynamicSchema, const Dv01 extends FuturesNumKey<S> | undefined = undefined>(
    opts: CheapestToDeliverOptions<S, Dv01>,
  ): FrameFn<S, CheapestToDeliverSchema<S, Dv01>>;
} = /* @__PURE__ */ dualFrame(
  "futures.cheapestToDeliver",
  "contract date on bondId cleanPrice futuresPrice conversionFactor accruedSettle accruedDelivery interimCoupon daysFromCouponToDelivery daysToDelivery repoRate bondDv01 dayCountBasis criterion",
  <
    S extends Schema = DynamicSchema,
    const Dv01 extends FuturesNumKey<S> | undefined = undefined,
  >(opts: CheapestToDeliverOptions<S, Dv01>): FrameFn<S, CheapestToDeliverSchema<S, Dv01>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.cheapestToDeliver() takes an options record.");
    const contractCol = ident(opts.contract);
    const explicitDate = resolveTimeAlias(opts.on as string | undefined, opts.date as string | undefined, "futures.cheapestToDeliver", "date");
    const bondIdCol = ident(opts.bondId);
    const cleanCol = ident(opts.cleanPrice);
    const futCol = ident(opts.futuresPrice);
    const cfCol = ident(opts.conversionFactor);
    const ai0Col = opts.accruedSettle !== undefined ? ident(opts.accruedSettle) : undefined;
    const ai1Col = opts.accruedDelivery !== undefined ? ident(opts.accruedDelivery) : undefined;
    const cpnCol = opts.interimCoupon !== undefined ? ident(opts.interimCoupon) : undefined;
    const dcCol = opts.daysFromCouponToDelivery !== undefined ? ident(opts.daysFromCouponToDelivery) : undefined;
    const daysCol = ident(opts.daysToDelivery);
    const repoCol = ident(opts.repoRate);
    const dv01Col = opts.bondDv01 !== undefined ? ident(opts.bondDv01) : undefined;
    const dayCountBasis = opts.dayCountBasis ?? 360;
    if (typeof dayCountBasis !== "number" || !Number.isFinite(dayCountBasis) || dayCountBasis <= 0) {
      fail("E-TYPE", `futures.cheapestToDeliver({ dayCountBasis }) must be a positive finite number, got ${String(dayCountBasis)}.`);
    }
    const criterion = opts.criterion ?? "max_irr";
    if (criterion !== "max_irr" && criterion !== "min_net_basis") {
      fail("E-TYPE", `futures.cheapestToDeliver({ criterion }) must be "max_irr" or "min_net_basis", got ${JSON.stringify(criterion)}.`);
    }

    const metricCol = criterion === "max_irr" ? "implied_repo_rate" : "net_basis";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "futures.cheapestToDeliver");
      const curRoles = safeRoles(frame);
      const dateCol =
        explicitDate !== undefined
          ? explicitDate
          : curRoles?.roles.eventTime !== undefined && !curRoles.inferred.includes("eventTime")
            ? curRoles.roles.eventTime
            : undefined;
      const partKeys = dateCol !== undefined && dateCol !== contractCol ? [contractCol, dateCol] : [contractCol];
      requireCol(frame, contractCol, { caller: "futures.cheapestToDeliver", label: "contract" });
      if (dateCol !== undefined) requireCol(frame, dateCol, { caller: "futures.cheapestToDeliver", label: "date" });
      requireCol(frame, bondIdCol, { caller: "futures.cheapestToDeliver", label: "bondId" });
      requireCol(frame, cleanCol, { numeric: true, caller: "futures.cheapestToDeliver", label: "cleanPrice" });
      requireCol(frame, futCol, { numeric: true, caller: "futures.cheapestToDeliver", label: "futuresPrice" });
      requireCol(frame, cfCol, { numeric: true, caller: "futures.cheapestToDeliver", label: "conversionFactor" });
      if (ai0Col !== undefined) requireCol(frame, ai0Col, { numeric: true, caller: "futures.cheapestToDeliver", label: "accruedSettle" });
      if (ai1Col !== undefined) requireCol(frame, ai1Col, { numeric: true, caller: "futures.cheapestToDeliver", label: "accruedDelivery" });
      if (cpnCol !== undefined) requireCol(frame, cpnCol, { numeric: true, caller: "futures.cheapestToDeliver", label: "interimCoupon" });
      if (dcCol !== undefined) {
        requireCol(frame, dcCol, { numeric: true, caller: "futures.cheapestToDeliver", label: "daysFromCouponToDelivery" });
      }
      requireCol(frame, daysCol, { numeric: true, caller: "futures.cheapestToDeliver", label: "daysToDelivery" });
      requireCol(frame, repoCol, { numeric: true, caller: "futures.cheapestToDeliver", label: "repoRate" });
      if (dv01Col !== undefined) requireCol(frame, dv01Col, { numeric: true, caller: "futures.cheapestToDeliver", label: "bondDv01" });

      let u: Frame<DynamicSchema> = frame.untyped();
      if (dateCol !== undefined) {
        const cur = safeRoles(u);
        if (cur !== undefined) {
          const existingEt = cur.roles.eventTime;
          if (existingEt === undefined || (existingEt === dateCol && cur.inferred.includes("eventTime"))) {
            u = withOptionalRoles(u, { eventTime: dateCol });
          }
        }
      }
      const rankKeys = [...new Set([...partKeys, bondIdCol])];
      const inColNames = frameColsOf(frame).map((c) => c.name);
      const extraTieCols = inColNames.filter((c) => !partKeys.includes(c) && c !== bondIdCol);
      const rankOrder =
        criterion === "max_irr"
          ? [desc("implied_repo_rate"), asc(bondIdCol), ...extraTieCols.map((c) => asc(c))]
          : [asc("net_basis"), asc(bondIdCol), ...extraTieCols.map((c) => asc(c))];
      u =
        inColNames.length > 0 || typeof (u as { expect?: unknown }).expect !== "function"
          ? u.distinct()
          : u.expect(law.unique(...(rankKeys as [string, ...string[]])), { assume: true });
      u = withOptionalRoles(u, { entityKeys: rankKeys });

      let out: Frame<DynamicSchema> = u
        .assign((r) => {
          const b = treasuryBasis({
            cleanPrice: r[cleanCol]!.cast(t.Float64),
            futuresPrice: r[futCol]!.cast(t.Float64),
            conversionFactor: r[cfCol]!.cast(t.Float64),
            ...(ai0Col !== undefined ? { accruedSettle: r[ai0Col]!.cast(t.Float64) } : {}),
            ...(ai1Col !== undefined ? { accruedDelivery: r[ai1Col]!.cast(t.Float64) } : {}),
            ...(cpnCol !== undefined ? { interimCoupon: r[cpnCol]!.cast(t.Float64) } : {}),
            ...(dcCol !== undefined ? { daysFromCouponToDelivery: r[dcCol]!.cast(t.Float64) } : {}),
            daysToDelivery: r[daysCol]!.cast(t.Float64),
            repoRate: r[repoCol]!.cast(t.Float64),
            ...(dv01Col !== undefined ? { bondDv01: r[dv01Col]!.cast(t.Float64) } : {}),
            dayCountBasis,
          });
          return {
            invoice_price: b.invoicePrice,
            dirty_price: b.dirtyPrice,
            gross_basis: b.grossBasis,
            implied_repo_rate: b.impliedRepoRate,
            carry: b.carry,
            net_basis: b.netBasis,
            ...(b.futuresDv01 !== undefined ? { futures_dv01: b.futuresDv01 } : {}),
          };
        })
        .filter((r) => r[metricCol]!.notNull())
        .qualify(rowNumber({ by: partKeys, orderBy: rankOrder }).eq(1));

      const ctdMeasures: (readonly [string, Measure])[] = [
        Object.freeze(["invoice_price", nonAdditiveRole("Treasury futures invoice price cannot be summed across contracts or dates.")] as const),
        Object.freeze(["dirty_price", nonAdditiveRole("Bond dirty price cannot be summed across contracts or dates.")] as const),
        Object.freeze(["gross_basis", nonAdditiveRole("Treasury futures gross basis cannot be summed or averaged across contracts.")] as const),
        Object.freeze(["implied_repo_rate", nonAdditiveRole("Implied repo rate cannot be summed or averaged across contracts.")] as const),
        Object.freeze(["carry", nonAdditiveRole("Treasury futures carry cannot be summed or averaged across contracts.")] as const),
        Object.freeze(["net_basis", nonAdditiveRole("Treasury futures net basis cannot be summed or averaged across contracts.")] as const),
      ];
      if (dv01Col !== undefined) {
        ctdMeasures.push(Object.freeze(["futures_dv01", nonAdditiveRole("Per-contract futures DV01 cannot be summed across dates.")] as const));
      }

      if (dateCol !== undefined && dateCol !== contractCol && safeRoles(out)?.roles.eventTime === dateCol) {
        out = withOptionalRoles(out, {
          entityKeys: [contractCol],
          eventTime: dateCol,
          uniqueOrder: true,
          measures: Object.freeze(ctdMeasures),
        });
      } else {
        out = withOptionalRoles(out, {
          entityKeys: partKeys,
          uniqueKeys: true,
          measures: Object.freeze(ctdMeasures),
        });
      }

      return out.typed<CheapestToDeliverSchema<S, Dv01>>();
    }) as FrameFn<S, CheapestToDeliverSchema<S, Dv01>>;
  },
);

// ---------------------------------------------------------------------------
// 5. Physical Basis, Seasonality & Positioning (spec/financial-packs.md §5.5)
// ---------------------------------------------------------------------------

/**
 * Physical / locational cash basis:
 * `spot - future` (default), or `(spot - future) / future` when `relative: true` (`NULL` when `future == 0`).
 */
export const physicalBasis: (opts: PhysicalBasisOptions) => FuturesFloatExpr = /* @__PURE__ */ takes(
  "futures.physicalBasis",
  "1 spot future relative",
  (opts: PhysicalBasisOptions): FuturesFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.physicalBasis() takes an options record.");
    const spot = asFloatExpr(opts.spot, "spot");
    const future = asFloatExpr(opts.future, "future");
    const relative = opts.relative ?? false;
    if (typeof relative !== "boolean") {
      fail("E-TYPE", `futures.physicalBasis({ relative }) must be a boolean, got ${String(relative)}.`);
    }
    if (!relative) return spot.sub(future) as unknown as FuturesFloatExpr;
    const valid = spot.notNull().and(future.notNull()).and(future.ne(0));
    const safeFuture = when([[future.ne(0), future]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
    return when([[valid, spot.sub(future).div(safeFuture)]], null) as unknown as FuturesFloatExpr;
  },
);

/**
 * Causal trailing multi-year seasonal z-score partitioned by `[...by, seasonKey]` (e.g. ISO week or month):
 * compares each observation strictly against the trailing `years` (default `5`) strictly preceding seasonal
 * occurrences via `shift(1)` + rolling window, emitting `<prefix>seasonal_mean`, `<prefix>seasonal_std`,
 * `<prefix>seasonal_z`, and `<prefix>seasonal_pct` (`Phi(seasonal_z) = 0.5 * erfc(-seasonal_z / sqrt(2))`).
 *
 * Assumes 1 observation per `(by, seasonKey)` per year (for example weekly EIA storage or monthly balance sheets);
 * for daily panels, resample or aggregate to the target seasonal cadence before calling `seasonalZScore()`.
 *
 * Certified causal by `checkCausal().ok === true` with zero opaque nodes.
 */
export const seasonalZScore: {
  <F extends FrameLike, const Prefix extends string = "">(
    frame: F,
    opts: SeasonalZScoreOptions<SchemaOfFrame<F>, Prefix>,
  ): SameFrame<F, SeasonalZScoreSchema<SchemaOfFrame<F>, Prefix>>;
  <S extends Schema = DynamicSchema, const Prefix extends string = "">(
    opts: SeasonalZScoreOptions<S, Prefix>,
  ): FrameFn<S, SeasonalZScoreSchema<S, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "futures.seasonalZScore",
  "value seasonKey orderBy on by years minPeriods ddof prefix",
  <
    S extends Schema = DynamicSchema,
    const Prefix extends string = "",
  >(opts: SeasonalZScoreOptions<S, Prefix>): FrameFn<S, SeasonalZScoreSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.seasonalZScore() takes an options record.");
    const valueCol = ident(opts.value);
    const seasonKeyCol = ident(opts.seasonKey);
    const years = opts.years ?? 5;
    if (!Number.isSafeInteger(years) || years < 2) {
      fail("E-TYPE", `futures.seasonalZScore({ years }) must be an integer >= 2, got ${String(years)}.`);
    }
    const minPeriods = opts.minPeriods ?? Math.min(2, years);
    if (!Number.isSafeInteger(minPeriods) || minPeriods < 2) {
      fail("E-TYPE", `futures.seasonalZScore({ minPeriods }) must be an integer >= 2, got ${String(minPeriods)}.`);
    }
    const ddof = opts.ddof ?? 1;
    if (ddof !== 0 && ddof !== 1) {
      fail("E-TYPE", `futures.seasonalZScore({ ddof }) must be 0 or 1, got ${String(ddof)}.`);
    }
    const explicitBy = opts.by !== undefined ? byListOf(opts.by) : undefined;
    if (opts.on !== undefined && opts.orderBy !== undefined) {
      fail("E-TYPE", "futures.seasonalZScore() cannot specify both `on` and `orderBy`; pass one or the other.");
    }
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;
    const prefix = requirePrefix(opts.prefix, "futures.seasonalZScore");
    const meanCol = ident(`${prefix}seasonal_mean`);
    const stdCol = ident(`${prefix}seasonal_std`);
    const zCol = ident(`${prefix}seasonal_z`);
    const pctCol = ident(`${prefix}seasonal_pct`);
    const sLag = "__fut_sz_lag1";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "futures.seasonalZScore");
      requireCol(frame, valueCol, { numeric: true, caller: "futures.seasonalZScore", label: "value" });
      requireCol(frame, seasonKeyCol, { caller: "futures.seasonalZScore", label: "seasonKey" });
      const byList = resolveByRole(frame, explicitBy, []).filter((c) => c !== seasonKeyCol);
      const partKeys = [...byList, seasonKeyCol];
      for (const c of byList) requireCol(frame, c, { caller: "futures.seasonalZScore", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "futures.seasonalZScore", label: "on" });
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const scope = {
        by: partKeys,
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
      };
      const rollOpts = {
        rows: years,
        ...scope,
        minPeriods,
      };

      const out = frame
        .untyped()
        .assign((r) => ({
          [sLag]: r[valueCol]!.cast(t.Float64).nanToNull().shift(1, scope as never),
        }))
        .assign((r) => ({
          [meanCol]: r[sLag]!.cast(t.Float64).mean().roll(rollOpts as never),
          [stdCol]: r[sLag]!.cast(t.Float64).std({ ddof }).roll(rollOpts as never),
        }))
        .assign((r) => {
          const val = r[valueCol]!.cast(t.Float64).nanToNull();
          const mean = r[meanCol]!.cast(t.Float64);
          const std = r[stdCol]!.cast(t.Float64);
          const ok = val.notNull().and(mean.notNull()).and(std.notNull()).and(std.gt(0));
          const safeStd = when([[std.gt(0), std]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
          return {
            [zCol]: when([[ok, val.sub(mean).div(safeStd)]], null),
          };
        })
        .assign((r) => {
          const z = r[zCol]!.cast(t.Float64);
          return {
            [pctCol]: when([[z.notNull(), z.mul(-INV_SQRT_2).erfc().mul(0.5)]], null),
          };
        })
        .drop(sLag);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([meanCol, nonAdditiveRole("Seasonal baseline mean cannot be summed or re-averaged across periods.")] as const),
          Object.freeze([stdCol, nonAdditiveRole("Seasonal baseline standard deviation cannot be summed or averaged.")] as const),
          Object.freeze([zCol, nonAdditiveRole("Seasonal z-score cannot be summed or averaged across periods.")] as const),
          Object.freeze([pctCol, nonAdditiveRole("Seasonal percentile cannot be summed or averaged across periods.")] as const),
        ]),
      }).typed<SeasonalZScoreSchema<S, Prefix>>();
    }) as FrameFn<S, SeasonalZScoreSchema<S, Prefix>>;
  },
);

/**
 * Causal CFTC Commitment of Traders (COT) positioning index:
 * - `<prefix>net_position = long - short`
 * - `<prefix>net_pct_oi = (long - short) / openInterest` (`NULL` when `openInterest <= 0`)
 * - `<prefix>cot_index = (net_pct_oi - min_w) / (max_w - min_w)` over trailing `rows` reports (default `156` ≈ 3 years;
 *   `NULL` when `max_w == min_w` or fewer than `minPeriods` reports exist).
 *
 * Certified causal by `checkCausal().ok === true` with zero opaque nodes.
 */
export const cotIndex: {
  <F extends FrameLike, const Prefix extends string = "">(
    frame: F,
    opts: CotIndexOptions<SchemaOfFrame<F>, Prefix>,
  ): SameFrame<F, CotIndexSchema<SchemaOfFrame<F>, Prefix>>;
  <S extends Schema = DynamicSchema, const Prefix extends string = "">(
    opts: CotIndexOptions<S, Prefix>,
  ): FrameFn<S, CotIndexSchema<S, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "futures.cotIndex",
  "long short openInterest orderBy on by rows minPeriods prefix",
  <
    S extends Schema = DynamicSchema,
    const Prefix extends string = "",
  >(opts: CotIndexOptions<S, Prefix>): FrameFn<S, CotIndexSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "futures.cotIndex() takes an options record.");
    const longCol = ident(opts.long);
    const shortCol = ident(opts.short);
    const oiCol = ident(opts.openInterest);
    const rows = opts.rows ?? 156;
    if (!Number.isSafeInteger(rows) || rows < 2) {
      fail("E-TYPE", `futures.cotIndex({ rows }) must be an integer >= 2, got ${String(rows)}.`);
    }
    const minPeriods = opts.minPeriods ?? Math.min(2, rows);
    if (!Number.isSafeInteger(minPeriods) || minPeriods < 2) {
      fail("E-TYPE", `futures.cotIndex({ minPeriods }) must be an integer >= 2, got ${String(minPeriods)}.`);
    }
    const byList = byListOf(opts.by);
    if (opts.on !== undefined && opts.orderBy !== undefined) {
      fail("E-TYPE", "futures.cotIndex() cannot specify both `on` and `orderBy`; pass one or the other.");
    }
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;
    const prefix = requirePrefix(opts.prefix, "futures.cotIndex");
    const netCol = ident(`${prefix}net_position`);
    const netPctCol = ident(`${prefix}net_pct_oi`);
    const idxCol = ident(`${prefix}cot_index`);
    const sMin = "__fut_cot_min";
    const sMax = "__fut_cot_max";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "futures.cotIndex");
      requireCol(frame, longCol, { numeric: true, caller: "futures.cotIndex", label: "long" });
      requireCol(frame, shortCol, { numeric: true, caller: "futures.cotIndex", label: "short" });
      requireCol(frame, oiCol, { numeric: true, caller: "futures.cotIndex", label: "openInterest" });
      for (const c of byList) requireCol(frame, c, { caller: "futures.cotIndex", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "futures.cotIndex", label: "on" });
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const scope = {
        ...byScopeOf(opts.by),
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
      };
      const rollOpts = {
        rows,
        ...scope,
        minPeriods,
      };

      const out = frame
        .untyped()
        .assign((r) => {
          const long = r[longCol]!.cast(t.Float64).nanToNull();
          const short = r[shortCol]!.cast(t.Float64).nanToNull();
          const oi = r[oiCol]!.cast(t.Float64).nanToNull();
          const net = long.sub(short);
          const safeOi = when([[oi.gt(0), oi]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
          return {
            [netCol]: net,
            [netPctCol]: when([[oi.gt(0).and(long.notNull()).and(short.notNull()), net.div(safeOi)]], null),
          };
        })
        .assign((r) => ({
          [sMin]: r[netPctCol]!.cast(t.Float64).min().roll(rollOpts as never),
          [sMax]: r[netPctCol]!.cast(t.Float64).max().roll(rollOpts as never),
        }))
        .assign((r) => {
          const np = r[netPctCol]!.cast(t.Float64);
          const lo = r[sMin]!.cast(t.Float64);
          const hi = r[sMax]!.cast(t.Float64);
          const range = hi.sub(lo);
          const ok = np.notNull().and(lo.notNull()).and(hi.notNull()).and(range.gt(0));
          const safeRange = when([[range.gt(0), range]], lit(1, t.Float64)) as unknown as FuturesFloatExpr;
          return {
            [idxCol]: when([[ok, np.sub(lo).div(safeRange)]], null),
          };
        })
        .drop(sMin, sMax);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([netCol, nonAdditiveRole("COT net open-interest position is a point-in-time snapshot and cannot be summed across reports.")] as const),
          Object.freeze([netPctCol, nonAdditiveRole("COT net % of open interest cannot be summed or averaged across reports.")] as const),
          Object.freeze([idxCol, nonAdditiveRole("COT positioning index cannot be summed or averaged across reports.")] as const),
        ]),
      }).typed<CotIndexSchema<S, Prefix>>();
    }) as FrameFn<S, CotIndexSchema<S, Prefix>>;
  },
);

/** Namespace bundle mirroring `@chdf/chdf/packs/futures` named exports. */
export const futures: FuturesNamespace = /* @__PURE__ */ Object.freeze({
  rollYield,
  convenienceYield,
  calendarSpread,
  futuresButterfly,
  curveButterfly,
  continuousReturns,
  futuresReturnDecomp,
  panamaAdjust,
  crackSpread,
  soybeanCrush,
  oilshare,
  cattleCrush,
  sparkSpread,
  darkSpread,
  sofrFutures,
  treasuryBasis,
  cheapestToDeliver,
  physicalBasis,
  seasonalZScore,
  cotIndex,
});
