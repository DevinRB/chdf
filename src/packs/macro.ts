// Macro-fundamentals, regimes & debt cycles pack (`@chdf/chdf/packs/macro`, §3.2, §5.6; decision 0125).
//
// Pure functions expanding eagerly to core chdf Expr, Roles, and Frame nodes with zero runtime dependencies,
// zero prototype patching, zero custom IR nodes, and zero `fn.*` escape hatches:
// - Bitemporal point-in-time alignment & role presets (`vintageAsOf`, `vintageRoles`, `balanceSheetRoles`)
// - Growth x inflation regimes & surprises (`macroSurprise`, `macroQuadrant`, `regimeAttribution`)
// - Debt cycles & sovereign/corporate fundamentals (`debtDynamics`, `debtServiceRatio`, `maturityWall`, `creditFundamentals`)
// - Rates, inflation decomposition, policy pricing & FX (`fisherRealRate`, `breakevenInflation`, `forwardInflation`,
//   `fedFundsImpliedMove`, `realExchangeRate`, `fxCarry`)
//
// Every plan produced by `@chdf/chdf/packs/macro` round-trips through `loadPlan(..., { mode: "safe" })`
// with zero `allowFunctions`.
//
// Citations:
// - Bridgewater Associates, *The All Weather Story*: https://www.bridgewater.com/research-and-insights/the-all-weather-story
// - Bridgewater Associates, *Principles for Navigating Big Debt Crises*: https://www.bridgewater.com/big-debt-crises/principles-for-navigating-big-debt-crises-by-ray-dalio.pdf
// - Bank for International Settlements (BIS), *Debt Service Ratios for the Private Non-Financial Sector*: https://www.bis.org/statistics/dsr.htm
// - IMF Working Paper WP/18/140, *A Macroeconomic Approach to the Term Premium*: https://www.imf.org/-/media/files/publications/wp/2018/wp18140.pdf
// - Federal Reserve Board FEDS 2010-19, *The Informational Content of Treasury Inflation-Protected Security Prices*: https://www.federalreserve.gov/pubs/feds/2010/201019/index.html
// - NBER Working Paper w35956, *Ratings, Debt, and Deficits* (r - g debt dynamics): https://www.nber.org/system/files/working_papers/w35956/w35956.pdf
// - CME Group, *Understanding the CME Group FedWatch Tool Methodology*: https://www.cmegroup.com/articles/2023/understanding-the-cme-group-fedwatch-tool-methodology.html

import type * as C from "../../spec/contracts.ts";
import type {
  AnyFrame,
  ColType,
  CountCol,
  DynamicSchema,
  Expr,
  FixedDurationInput,
  Frame,
  FrameFn,
  LocalFrame,
  Measure,
  NumericKey,
  OrderSpec,
  Schema,
  ScopedRoles,
  SumCol,
  TDate,
  TFloat,
  TStr,
  TemporalKey,
  TypeSpecs,
} from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { fail } from "../errors.ts";
import { ascSpec, count as countImpl, descSpec, law as lawImpl, literal, when as whenImpl } from "../expr.ts";
import { given, takes } from "../takes.ts";
import { t as tImpl } from "../types.ts";
import { dualFrame, requireCol, requireFrame, requirePrefix } from "./_cols.ts";
import {
  additiveRole,
  asFloatExpr,
  assertNoOnAndOrderBy,
  byListOf,
  byScopeOf,
  frameColsOf,
  hasColNamed,
  isFrameLike,
  isPeriodEndExpr,
  isPlainRecord,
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
} from "./_shared.ts";
import type {
  EntityKeysOfFrame,
  FrameLike,
  MatchingFrame,
  PackAsofSchema,
  PackAssign,
  PackFloatExpr,
  PackFloatFields,
  PackNumExpr,
  PackNumInput,
  SameFrame,
  SchemaOfFrame,
} from "./_types.ts";

const t = tImpl as unknown as TypeSpecs;
const count = countImpl as unknown as typeof C.count;
const lit = literal as unknown as typeof C.lit;
const when = whenImpl as unknown as typeof C.when;
const asc = ascSpec as unknown as typeof C.asc;
const desc = descSpec as unknown as typeof C.desc;
const law = lawImpl as unknown as typeof C.law;

export type MacroNumExpr = PackNumExpr;
export type MacroNumInput = PackNumInput;
export type MacroFloatExpr = PackFloatExpr;

export type VintageAsOfSchema<
  L extends Schema,
  R extends Schema,
  By extends string = never,
  How extends "left" | "inner" = "left",
  RS extends string = "_right",
> = PackAsofSchema<L, R, By, How, RS>;

export type MacroSurpriseSchema<S extends Schema, Prefix extends string = ""> = PackFloatFields<
  S,
  Prefix,
  "surprise" | "surprise_z"
>;

export type RegimeAttributionSchema<
  S extends Schema,
  Regime extends keyof S & string,
  By extends keyof S & string = never,
  Prefix extends string = "",
> = string extends keyof S
  ? DynamicSchema
  : string extends Regime
    ? DynamicSchema
    : string extends By
      ? DynamicSchema
      : string extends Prefix
        ? DynamicSchema
        : {
            readonly [K in
              | Regime
              | By
              | `${Prefix}obs`
              | `${Prefix}hit_rate`
              | `${Prefix}ann_return`
              | `${Prefix}cagr`
              | `${Prefix}ann_vol`
              | `${Prefix}sharpe`]: K extends `${Prefix}obs`
              ? CountCol
              : K extends
                    | `${Prefix}hit_rate`
                    | `${Prefix}ann_return`
                    | `${Prefix}cagr`
                    | `${Prefix}ann_vol`
                    | `${Prefix}sharpe`
                ? ColType<TFloat, true>
                : K extends keyof S
                  ? S[K]
                  : never;
          };

export type MaturityWallSchema<
  S extends Schema,
  Bucket extends keyof S & string,
  P extends NumericKey<S>,
  By extends keyof S & string = never,
  RefiRate extends number | (keyof S & string) | undefined = undefined,
> = string extends keyof S
  ? DynamicSchema
  : string extends Bucket
    ? DynamicSchema
    : string extends By
      ? DynamicSchema
      : {
          readonly [K in
            | By
            | Bucket
            | "maturing_principal"
            | "share_of_total"
            | "weighted_avg_coupon"
            | ([RefiRate] extends [undefined] ? never : "rate_reset_shock")]: K extends "maturing_principal"
            ? SumCol<S, P>
            : K extends (
                  | "share_of_total"
                  | "weighted_avg_coupon"
                  | ([RefiRate] extends [undefined] ? never : "rate_reset_shock")
                )
              ? ColType<TFloat, true>
              : K extends keyof S
                ? S[K]
                : never;
        };

export type ConvertCurrencyOutCol<
  Val extends string,
  BaseCcy extends string,
  As extends string | undefined,
  Prefix extends string,
> = [As] extends [string] ? As : `${Prefix}${Val}_${Lowercase<BaseCcy>}`;

export type ConvertCurrencyFxCol<
  FxCol extends string | undefined,
  Prefix extends string,
> = [FxCol] extends [string] ? FxCol : `${Prefix}fx_rate`;

export type ConvertCurrencySchema<
  S extends Schema,
  OutCol extends string,
  FxCol extends string = "fx_rate",
  Prefix extends string = "",
  LocalReturn extends string | undefined = undefined,
  HasCarry extends boolean = false,
> = string extends keyof S
  ? DynamicSchema
  : string extends OutCol
    ? DynamicSchema
    : string extends FxCol
      ? DynamicSchema
      : string extends Prefix
        ? DynamicSchema
        : PackAssign<
            S,
            { readonly [K in OutCol | FxCol]: ColType<TFloat, true> } &
              ([LocalReturn] extends [string]
                ? {
                    readonly [K in
                      | `${Prefix}local_return`
                      | `${Prefix}fx_return`
                      | `${Prefix}unhedged_return`
                      | (HasCarry extends true ? `${Prefix}hedged_return` : never)]: ColType<TFloat, true>;
                  }
                : {})
          >;

export interface VintageAsOfOptions<
  By extends string = string,
  How extends "left" | "inner" = "left" | "inner",
  RS extends string = string,
> {
  /** Point-in-time decision timestamp column on `base` (alias for `asOf`, default annotated `eventTime` or `"date"`). */
  readonly on?: string;
  /** Point-in-time decision timestamp column on `base` (default annotated `eventTime` or `"date"`). */
  readonly asOf?: string;
  /** Publication / release timestamp column on `macroSeries` (default `"published_at"`). */
  readonly publishedAt?: string;
  /**
   * Reference period column on `macroSeries` (default `"period_date"`).
   * When multiple reference periods share the same `(by, publishedAt)` publication timestamp,
   * selects the latest `periodDate` deterministically. Pass `null` when `macroSeries` has no period column
   * (uses `tieBreak`, defaulting to `"unique"`).
   */
  readonly periodDate?: string | null;
  /**
   * Enforce a causal monotone reference-period frontier before `asofJoin` (default `true` when `periodDate` is active):
   * filters out retroactive revisions to strictly older reference periods (`periodDate < cumMax(periodDate)` ordered by
   * `publishedAt`) so an out-of-order revision to e.g. `2024-Q1` published on `2025-02-15` never overwrites an already-published
   * `2024-Q4` release, while revisions to the current latest period (`periodDate == cumMax(periodDate)`) and new releases are retained.
   * Pass `false` to join strictly to the most recent publication row regardless of reference period.
   */
  readonly latestPeriod?: boolean;
  /** Optional equality join key(s) shared by `base` and `macroSeries` (e.g. `"country"` or `["country", "series_id"]`). */
  readonly by?: By | readonly By[];
  /** Optional maximum staleness tolerance (e.g. `"90d"`, `"365d"`). */
  readonly tolerance?: FixedDurationInput;
  /** Whether an exact publication timestamp match `publishedAt == asOf` is permitted (default `true`, unless `strictBefore: true`). */
  readonly allowExact?: boolean;
  /**
   * Convenience guard for daily `Date` panels (default `false`): when `true`, requires `publishedAt < asOf`
   * (`allowExact: false`) to prevent same-day intraday release lookahead. Cannot be combined with `allowExact: true`.
   */
  readonly strictBefore?: boolean;
  /** Join mode: `"left"` (default) or `"inner"`. */
  readonly how?: How;
  /** Explicit tie-break column(s) or `"unique"` on `macroSeries` when multiple rows share `(by, publishedAt)`. */
  readonly tieBreak?: "unique" | string | readonly string[];
  /** Suffix for overlapping non-key columns from `macroSeries`. */
  readonly suffix?: RS;
  /** Optional system-recording / ingestion timestamp column on `macroSeries` (dual-clock `#512`). */
  readonly recordedAt?: string;
  /**
   * Optional recording-time cutoff for dual-clock joins (`#512`): either a temporal column name on `base`
   * (`right[recordedAt] <= left[recordedAsOf]`) or a fixed/parameterized cutoff expression/literal.
   * When omitted under `vintagePolicy: "strict"` with an active `recordedAt`, defaults to `base`'s annotated
   * `recordedAt` column else `asOf`.
   */
  readonly recordedAsOf?:
    | string
    | C.Lit<C.TTime | C.TDate>
    | C.Placeholder<string>
    | Expr<C.TTime | C.TDate, false>;
  /**
   * Dual-clock vintage policy (`#512`, default `"strict"` when `recordedAt` is active):
   * - `"strict"` enforces `right.recordedAt <= left.recordedAsOf` via `asofJoin({ recordedAt })`.
   * - `"allowBackfill"` keeps `publishedAt <= asOf` strictly enforced while permitting historical backfills with later `recordedAt`.
   */
  readonly vintagePolicy?: "strict" | "allowBackfill";
}

export interface VintageRolesOptions {
  /** Publication / release timestamp column (default `"published_at"`). Sets both `eventTime` and `knownAt`. */
  readonly publishedAt?: string;
  /** Optional system-recording / ingestion timestamp column (dual-clock `recordedAt` role, `#512`). */
  readonly recordedAt?: string;
  /** Series / entity key column(s) (default `["series_id"]`). */
  readonly entityKeys?: string | readonly string[];
  /** Whether `(entityKeys, publishedAt)` uniquely orders rows (default `true`). */
  readonly uniqueOrder?: boolean;
  /** Optional value column tagged as `nonAdditive` (macro rates/indices cannot be summed across vintages). */
  readonly value?: string;
  /** Optional unit label attached to `value` when provided. */
  readonly unit?: string;
}

export interface BalanceSheetRatioDef {
  /** Column holding the ratio (e.g. `"debt_to_gdp"` or `"interest_coverage"`). */
  readonly column: string;
  /** Numerator column (e.g. `"public_debt"` or `"ebitda"`). */
  readonly numerator: string;
  /** Denominator column (e.g. `"gdp"` or `"interest_expense"`). */
  readonly denominator: string;
  /** Optional scale multiplier (e.g. `100` for percent, `10000` for bps). */
  readonly scale?: number;
}

export interface BalanceSheetRolesOptions {
  /** Reporting period timestamp column (default `"date"`). */
  readonly eventTime?: string;
  /** Optional system-recording / ingestion timestamp column (dual-clock `recordedAt` role, `#512`). */
  readonly recordedAt?: string;
  /** Entity key column(s) identifying each issuer/sovereign (default `["entity"]`). Used as `entityKey` for `snapshot` stock columns. */
  readonly entityKeys?: string | readonly string[];
  /** Whether `(entityKeys, eventTime)` uniquely orders rows (default `true`). */
  readonly uniqueOrder?: boolean;
  /** Stock / balance-sheet level columns tagged as `snapshot` (cannot be summed across periods). */
  readonly stocks?: readonly string[];
  /** Flow / income-statement columns tagged as `additive`. */
  readonly flows?: readonly string[];
  /** Ratio columns tagged as `ratio` so `rollup()` recomputes `sum(numerator) / sum(denominator)`. */
  readonly ratios?: readonly BalanceSheetRatioDef[];
  /** Non-additive rate, price, or index columns tagged as `nonAdditive`. */
  readonly nonAdditive?: readonly string[];
  /** Currency column enforcing `L12` single-currency aggregation safety. */
  readonly currencyColumn?: string;
  /** Fixed currency code when all rows share a single currency. */
  readonly currency?: string;
  /** Optional unit label attached to stock and flow measures. */
  readonly unit?: string;
}

export type PeriodEndSnapshotSchema<S extends Schema, As extends string = "period_end"> = string extends As
  ? DynamicSchema
  : PackAssign<S, { readonly [K in As]: ColType<TDate, false> }>;

export interface PeriodEndSnapshotOptions<
  S extends Schema = DynamicSchema,
  As extends string = "period_end",
> {
  /** Temporal column name (alias for `time`, default annotated `eventTime` or `"date"`). */
  readonly on?: TemporalKey<S>;
  /** Temporal column name (default annotated `eventTime` or `"date"`). */
  readonly time?: TemporalKey<S>;
  /** Target calendar period boundary: `"month"` (default) or `"quarter"`. */
  readonly period?: "month" | "quarter";
  /**
   * Snapshot selection mode:
   * - `"last"` (default): selects the latest observation per `(by..., period_end)` via `latestBy` (handles trading calendars).
   * - `"exact"`: filters strictly to rows falling on the exact calendar period-end date (`isEndOfMonth` / quarter-end).
   */
  readonly mode?: "last" | "exact";
  /** Optional partition / entity key column(s), e.g. `"country"` or `["country", "series_id"]`. */
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  /** Optional IANA time zone for `DateTime` / `DateTime64` columns (defaults to column zone or `"UTC"`). */
  readonly tz?: string;
  /** Output period-end date column name (default `"period_end"`). */
  readonly as?: As;
  /** Optional deterministic tie-break column(s) when multiple rows share `(by, time)` in `"last"` mode. */
  readonly tieBreak?: string | readonly string[];
}

export interface MacroSurpriseOptions<
  S extends Schema = DynamicSchema,
  A extends NumericKey<S> = NumericKey<S>,
  E extends NumericKey<S> = NumericKey<S>,
  Prefix extends string = string,
> {
  /** Observed macro release column name. */
  readonly actual: A;
  /**
   * Optional consensus / expected release column name.
   * When omitted, expected value is computed causally as the trailing mean of the `rows` strictly preceding bars.
   */
  readonly expected?: E;
  /** Temporal column name used for ordering when `orderBy` is omitted. */
  readonly on?: TemporalKey<S>;
  /** Optional partition key(s), e.g. `"country"` or `["country", "series_id"]`. */
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  /** Explicit deterministic total order (required if `on` is omitted and frame has no annotated `eventTime`). */
  readonly orderBy?: OrderSpec;
  /** Trailing lookback window in observations (default `12`). */
  readonly rows?: number;
  /** Minimum observations required before emitting z-score (default `3`, must be `>= 2`). */
  readonly minPeriods?: number;
  /** Degrees of freedom for trailing std (`1` sample default, or `0` population). */
  readonly ddof?: 0 | 1;
  /** Output column name prefix (default `""`), emitting `<prefix>surprise` and `<prefix>surprise_z`. */
  readonly prefix?: Prefix;
}

export interface MacroQuadrantOptions {
  /** Growth signal (e.g. GDP surprise z-score or YoY momentum). */
  readonly growth: MacroNumInput;
  /** Inflation signal (e.g. CPI surprise z-score or YoY momentum). */
  readonly inflation: MacroNumInput;
  /** Threshold separating rising vs. falling growth (default `0`). */
  readonly growthThreshold?: MacroNumInput;
  /** Threshold separating rising vs. falling inflation (default `0`). */
  readonly inflationThreshold?: MacroNumInput;
}

export interface RegimeAttributionOptions<
  S extends Schema = DynamicSchema,
  Regime extends keyof S & string = keyof S & string,
  By extends keyof S & string = keyof S & string,
  Prefix extends string = string,
> {
  /** Macro regime column name (e.g. `"regime"` or `"quadrant"`). */
  readonly regime: Regime;
  /** Return column name (periodic return in decimal). */
  readonly returns: NumericKey<S>;
  /** Optional additional grouping column(s) alongside `regime` (e.g. `"asset"` or `["asset", "country"]`). */
  readonly by?: By | readonly By[];
  /** Annualization factor (periods per year, default `252`). */
  readonly annualize?: number;
  /** Per-period risk-free rate subtracted before computing Sharpe (default `0`). */
  readonly riskFree?: number;
  /** Degrees of freedom for volatility & Sharpe (`1` sample default, or `0` population). */
  readonly ddof?: 0 | 1;
  /** Filter out rows with `NULL` `regime` or `returns` before grouping (default `true`). */
  readonly dropNull?: boolean;
  /** Minimum observations required per regime group before emitting return/vol/Sharpe/CAGR/hit-rate metrics (default `1`, must be integer `>= 1`). */
  readonly minPeriods?: number;
  /** @deprecated Prefer `minPeriods`. Minimum observations required per regime group before emitting metrics (default `1`). */
  readonly minObs?: number;
  /** Output metric column prefix (default `""`), emitting `<prefix>obs`, `<prefix>hit_rate`, `<prefix>ann_return`, `<prefix>cagr`, `<prefix>ann_vol`, `<prefix>sharpe`. */
  readonly prefix?: Prefix;
}

export interface DebtDynamicsOptions {
  /** Lagged debt-to-GDP ratio `d_{t-1}` (decimal e.g. `1.20` for 120%, or % of GDP matching `primaryBalance`). */
  readonly debtToGdp: MacroNumInput;
  /** Effective nominal interest rate `r` (decimal, e.g. `0.04`). */
  readonly nominalRate: MacroNumInput;
  /** Nominal GDP growth rate `g` (decimal, e.g. `0.05`). */
  readonly nominalGrowth: MacroNumInput;
  /** Primary fiscal balance `pb` (surplus > 0, deficit < 0) in same units as `debtToGdp` (default `0`). */
  readonly primaryBalance?: MacroNumInput;
}

export interface DebtDynamicsResult {
  /** Growth-rate differential `g - r`. */
  readonly growthRateSpread: MacroFloatExpr;
  /** Automatic snowball term `((r - g) / (1 + g)) * d`. `NULL` when `1 + g <= 0`. */
  readonly snowball: MacroFloatExpr;
  /** Debt-stabilizing primary balance `pb* = snowball`. `NULL` when `1 + g <= 0`. */
  readonly stabilizingPrimaryBalance: MacroFloatExpr;
  /** Projected one-period debt-to-GDP change `snowball - pb`. `NULL` when `1 + g <= 0`. */
  readonly projectedDebtChange: MacroFloatExpr;
}

export interface DebtServiceRatioOptions {
  /** Debt-to-income ratio `D / Y` (annual ratio when `periodsPerYear > 1`, or periodic ratio when `periodsPerYear == 1`; must be `>= 0`). */
  readonly debtToIncome: MacroNumInput;
  /** Interest rate `i` (annual rate when `periodsPerYear > 1`, or periodic rate matching `maturityPeriods` when `periodsPerYear == 1`; `1 + i_period > 0`). */
  readonly rate: MacroNumInput;
  /** Average remaining maturity in periods `s > 0` (mutually exclusive with `maturityYears`). */
  readonly maturityPeriods?: MacroNumInput;
  /** Average remaining maturity in years `> 0`, scaled to `maturityYears * periodsPerYear` periods (mutually exclusive with `maturityPeriods`). */
  readonly maturityYears?: MacroNumInput;
  /**
   * Payment / income periods per year (default `1`).
   * Set `periodsPerYear: 4` for BIS quarterly DSR when passing annual `debtToIncome` and annual `rate`:
   * scales `d_period = debtToIncome * periodsPerYear`, `i_period = rate / periodsPerYear`, and (if `maturityYears` is given) `s = maturityYears * periodsPerYear`.
   */
  readonly periodsPerYear?: number;
}

export interface MaturityWallOptions<
  S extends Schema = DynamicSchema,
  Bucket extends keyof S & string = keyof S & string,
  P extends NumericKey<S> = NumericKey<S>,
  By extends keyof S & string = keyof S & string,
  RefiRate extends number | (keyof S & string) | undefined = number | (keyof S & string) | undefined,
> {
  /** Maturity bucket column (e.g. `"maturity_year"` or `"maturity_quarter"`). */
  readonly bucket: Bucket;
  /** Principal / face value column. */
  readonly principal: P;
  /** Coupon rate column (decimal, e.g. `0.045`). */
  readonly coupon: NumericKey<S>;
  /** Optional grouping key(s) such as `"issuer"` or `["issuer", "currency"]`. */
  readonly by?: By | readonly By[];
  /** Optional refinancing rate (finite constant or column name). Emits `rate_reset_shock = maturing_principal * (refiRate - weighted_avg_coupon)`. */
  readonly refiRate?: RefiRate;
}

export interface CreditFundamentalsOptions {
  readonly ebitda: MacroNumInput;
  readonly interestExpense: MacroNumInput;
  readonly totalDebt: MacroNumInput;
  /** Cash and equivalents subtracted from `totalDebt` for `netLeverage` (default `0`). */
  readonly cash?: MacroNumInput;
  /** Total fixed charges for `fixedChargeCoverage` (defaults to `interestExpense`). */
  readonly fixedCharges?: MacroNumInput;
  /** Book or market equity for `debtToCapital = totalDebt / (totalDebt + equity)`. When omitted, `debtToCapital` evaluates to `NULL`. */
  readonly equity?: MacroNumInput;
}

export interface CreditFundamentalsResult {
  readonly interestCoverage: MacroFloatExpr;
  readonly grossLeverage: MacroFloatExpr;
  readonly netLeverage: MacroFloatExpr;
  readonly fixedChargeCoverage: MacroFloatExpr;
  readonly debtToCapital: MacroFloatExpr;
}

export interface FisherRealRateOptions {
  /** Nominal interest rate (decimal). */
  readonly nominal: MacroNumInput;
  /** Inflation rate (decimal). */
  readonly inflation: MacroNumInput;
  /**
   * Use exact Fisher identity `(1 + nominal) / (1 + inflation) - 1` (default `true`, matching textbook Fisher real rates);
   * pass `exact: false` for linear `nominal - inflation`. (Contrast `breakevenInflation`, which defaults `exact: false` per street TIPS quoting convention.)
   */
  readonly exact?: boolean;
}

export interface BreakevenInflationOptions {
  /** Nominal Treasury yield (decimal). */
  readonly nominalYield: MacroNumInput;
  /** Real TIPS / inflation-linked yield (decimal). */
  readonly realYield: MacroNumInput;
  /**
   * Use exact Fisher breakeven `(1 + nominalYield) / (1 + realYield) - 1` when `true`;
   * defaults to `false` (`nominalYield - realYield`), matching universal Treasury/TIPS market convention.
   * (Contrast `fisherRealRate`, which defaults `exact: true`.)
   */
  readonly exact?: boolean;
}

export interface ForwardInflationOptions {
  readonly nearRate: MacroNumInput;
  readonly nearTime: MacroNumInput;
  readonly farRate: MacroNumInput;
  readonly farTime: MacroNumInput;
  /**
   * Compounding convention:
   * - `"linear"` (default) or `"continuous"` (alias): `(farTime * farRate - nearTime * nearRate) / (farTime - nearTime)`
   * - `"compound"` or `"annual"` (alias): `((1 + farRate)^farTime / (1 + nearRate)^nearTime)^(1 / (farTime - nearTime)) - 1`.
   */
  readonly compounding?: "linear" | "continuous" | "compound" | "annual";
}

export interface FedFundsImpliedMoveOptions {
  /** 30-day Fed Funds futures price on 100-minus-rate scale (e.g. `95.50` -> `0.045`). */
  readonly futuresPrice: MacroNumInput;
  /** Effective pre-meeting Federal Funds rate (decimal, e.g. `0.045`). */
  readonly preMeetingRate: MacroNumInput;
  /** Number of days in the month before the new policy rate takes effect (`0 <= meetingDay < daysInMonth`). */
  readonly meetingDay: MacroNumInput;
  /** Total calendar days in the contract month (`daysInMonth > 0`). */
  readonly daysInMonth: MacroNumInput;
  /** Policy rate move increment in decimal (default `0.0025` = 25 bps). */
  readonly step?: MacroNumInput;
}

export interface FedFundsImpliedMoveResult {
  readonly impliedAvgRate: MacroFloatExpr;
  readonly postMeetingRate: MacroFloatExpr;
  readonly expectedMoveBps: MacroFloatExpr;
  /** Unclamped signed policy steps priced by futures: `(postMeetingRate - preMeetingRate) / step` (e.g. `+1.5` for +37.5 bps = 50% +25bp / 50% +50bp). */
  readonly expectedSteps: MacroFloatExpr;
  /** Single-step hike probability clamped to `[0, 1]` (`clamp(expectedSteps, 0, 1)`). Use `expectedSteps` for multi-step (>1 step) moves. */
  readonly impliedHikeProb: MacroFloatExpr;
  /** Single-step cut probability clamped to `[0, 1]` (`clamp(-expectedSteps, 0, 1)`). Use `expectedSteps` for multi-step (>1 step) moves. */
  readonly impliedCutProb: MacroFloatExpr;
}

export interface RealExchangeRateOptions {
  /** Nominal exchange rate `e_nom` (domestic currency per unit of foreign currency). */
  readonly nominalFx: MacroNumInput;
  /** Foreign price index `P_foreign > 0`. */
  readonly foreignPrice: MacroNumInput;
  /** Domestic price index `P_domestic > 0`. */
  readonly domesticPrice: MacroNumInput;
  /** Optional equilibrium PPP real exchange rate baseline (`> 0`) to compute `pppDeviation = realFx / pppBaseline - 1`. */
  readonly pppBaseline?: MacroNumInput;
}

export interface RealExchangeRateResult {
  readonly realFx: MacroFloatExpr;
  readonly pppDeviation?: MacroFloatExpr;
}

export interface FxCarryOptions {
  /** Domestic (or quote-currency under `"pair_base_quote"`) interest rate (decimal). */
  readonly domesticRate: MacroNumInput;
  /** Foreign (or base-currency under `"pair_base_quote"`) interest rate (decimal). */
  readonly foreignRate: MacroNumInput;
  /** Optional spot FX rate (`> 0`) for forward-implied carry (domestic/foreign = quote/base). */
  readonly spot?: MacroNumInput;
  /** Optional forward FX rate (`> 0`) for forward-implied carry (domestic/foreign = quote/base). */
  readonly forward?: MacroNumInput;
  /** Forward tenor in years (`> 0`, default `1`). */
  readonly time?: MacroNumInput;
  /**
   * FX carry sign convention:
   * - `"domestic_per_foreign"` (default): carry of holding domestic currency funded in foreign (`domesticRate - foreignRate`, forward-implied `(forward / spot - 1) / time`).
   * - `"pair_base_quote"`: long-pair carry (long base/foreign currency funded in quote/domestic currency, e.g. long `EURUSD`: `foreignRate - domesticRate`, forward-implied `(spot / forward - 1) / time`).
   */
  readonly quoteConvention?: "domestic_per_foreign" | "pair_base_quote";
}

export interface FxCarryResult {
  readonly rateDiffCarry: MacroFloatExpr;
  readonly forwardImpliedCarry?: MacroFloatExpr;
}

export interface ConvertCurrencyOptions<
  Val extends string = string,
  BaseCcy extends string = string,
  As extends string | undefined = string | undefined,
  FxCol extends string | undefined = string | undefined,
  Prefix extends string = string,
  LocalReturn extends string | undefined = string | undefined,
  CarryCol extends string | undefined = string | undefined,
  FwdCol extends string | undefined = string | undefined,
> {
  /** Monetary value column on `base` to translate into `baseCurrency`. */
  readonly value: Val;
  /** Target reporting / base currency code (e.g. `"USD"`). Rows already in `baseCurrency` use `fx_rate = 1.0`. */
  readonly baseCurrency: BaseCcy;
  /** Currency code column on `base` (default `"currency"`). Also used on `fxRates` unless `fxCurrency` is specified. */
  readonly currency?: string;
  /** Currency code column on `fxRates` when named differently from `currency`. */
  readonly fxCurrency?: string;
  /** Point-in-time timestamp column on `base` (alias for `asOf`, default annotated `eventTime` or `"date"`). */
  readonly on?: string;
  /** Point-in-time timestamp column on `base` (default annotated `eventTime` or `"date"`). */
  readonly asOf?: string;
  /** FX quote timestamp column on `fxRates` (defaults to `asOf`, or `"date"`). */
  readonly time?: string;
  /** Spot FX rate column on `fxRates`, quoted as `baseCurrency` per 1 unit of foreign currency (e.g. `EURUSD = 1.10`, default `"spot"`). */
  readonly spot?: string;
  /** Optional forward FX rate column on `fxRates` for period FX hedge carry `forward / spot - 1` (mutually exclusive with `carryRate`). */
  readonly forward?: FwdCol;
  /** Optional per-period FX hedge carry rate column on `fxRates` (mutually exclusive with `forward`). */
  readonly carryRate?: CarryCol;
  /**
   * Optional local-currency periodic return column on `base`. When provided, emits `<prefix>local_return`,
   * `<prefix>fx_return`, `<prefix>unhedged_return = (1 + r_loc) * (1 + r_fx) - 1`, and (when `carryRate` or
   * `forward` is supplied) `<prefix>hedged_return = local_return + carry`.
   */
  readonly localReturn?: LocalReturn;
  /**
   * Optional entity/position key column(s) on `base` for computing holding-period `fx_return` across `base`'s
   * own timestamp cadence. When omitted, `fx_return` is computed causally on `fxRates` per currency ordered by `time`.
   */
  readonly by?: string | readonly string[];
  /** Causal ASOF join direction (only `"backward"` is supported, default `"backward"`). */
  readonly direction?: "backward";
  /** Optional maximum FX quote staleness tolerance (e.g. `"5d"`). */
  readonly tolerance?: FixedDurationInput;
  /** Whether an exact FX quote timestamp match `time == asOf` is permitted (default `true`). */
  readonly allowExact?: boolean;
  /** Tie-break specification on `fxRates` when multiple FX quotes share `(currency, time)` (default `"unique"`). */
  readonly tieBreak?: "unique" | string | readonly string[];
  /** Output converted value column name (default `${prefix}${value}_${baseCurrency.toLowerCase()}`). */
  readonly as?: As;
  /** Output FX rate column name (default `${prefix}fx_rate`). */
  readonly fxCol?: FxCol;
  /** Optional output column prefix (default `""`). */
  readonly prefix?: Prefix;
}

export interface MacroNamespace {
  readonly vintageAsOf: typeof vintageAsOf;
  readonly vintageRoles: typeof vintageRoles;
  readonly balanceSheetRoles: typeof balanceSheetRoles;
  readonly periodEndSnapshot: typeof periodEndSnapshot;
  readonly macroSurprise: typeof macroSurprise;
  readonly macroQuadrant: typeof macroQuadrant;
  readonly regimeAttribution: typeof regimeAttribution;
  readonly debtDynamics: typeof debtDynamics;
  readonly debtServiceRatio: typeof debtServiceRatio;
  readonly maturityWall: typeof maturityWall;
  readonly creditFundamentals: typeof creditFundamentals;
  readonly fisherRealRate: typeof fisherRealRate;
  readonly breakevenInflation: typeof breakevenInflation;
  readonly forwardInflation: typeof forwardInflation;
  readonly fedFundsImpliedMove: typeof fedFundsImpliedMove;
  readonly realExchangeRate: typeof realExchangeRate;
  readonly fxCarry: typeof fxCarry;
  readonly convertCurrency: typeof convertCurrency;
}

function clamp01(x: MacroFloatExpr): MacroFloatExpr {
  const clean = x.nanToNull() as unknown as MacroFloatExpr;
  return when(
    [
      [clean.lt(0), lit(0, t.Float64)],
      [clean.gt(1), lit(1, t.Float64)],
    ],
    clean,
  ) as unknown as MacroFloatExpr;
}

function nullFloat(): MacroFloatExpr {
  return lit(null, t.Float64) as unknown as MacroFloatExpr;
}

// ---------------------------------------------------------------------------
// 1. Bitemporal Point-in-Time Alignment & Role Presets (spec/financial-packs.md §4.1)
// ---------------------------------------------------------------------------

const VINTAGE_ASOF_KEYS = [
  "on",
  "asOf",
  "publishedAt",
  "periodDate",
  "latestPeriod",
  "recordedAt",
  "recordedAsOf",
  "vintagePolicy",
  "by",
  "tolerance",
  "allowExact",
  "strictBefore",
  "how",
  "tieBreak",
  "suffix",
] as const;

function parseVintageAsOfOptions(opts: VintageAsOfOptions) {
  const explicitAsOf = resolveTimeAlias(opts.on, opts.asOf, "macro.vintageAsOf", "asOf");
  const how = opts.how ?? "left";
  if (how !== "left" && how !== "inner") {
    fail("E-TYPE", `macro.vintageAsOf({ how }) must be "left" or "inner", got ${JSON.stringify(how)}.`);
  }
  if (opts.allowExact !== undefined && typeof opts.allowExact !== "boolean") {
    fail("E-TYPE", `macro.vintageAsOf({ allowExact }) must be a boolean, got ${String(opts.allowExact)}.`);
  }
  const strictBefore = opts.strictBefore ?? false;
  if (typeof strictBefore !== "boolean") {
    fail("E-TYPE", `macro.vintageAsOf({ strictBefore }) must be a boolean, got ${String(strictBefore)}.`);
  }
  if (strictBefore && opts.allowExact === true) {
    fail("E-TYPE", "macro.vintageAsOf() cannot combine strictBefore: true with allowExact: true.");
  }
  const allowExact = strictBefore ? false : (opts.allowExact ?? true);

  if (opts.vintagePolicy !== undefined && opts.vintagePolicy !== "strict" && opts.vintagePolicy !== "allowBackfill") {
    fail("E-TYPE", `macro.vintageAsOf({ vintagePolicy }) must be "strict" or "allowBackfill", got ${JSON.stringify(opts.vintagePolicy)}.`);
  }
  const vintagePolicy = opts.vintagePolicy ?? "strict";

  if (opts.latestPeriod !== undefined && typeof opts.latestPeriod !== "boolean") {
    fail("E-TYPE", `macro.vintageAsOf({ latestPeriod }) must be a boolean, got ${String(opts.latestPeriod)}.`);
  }
  const periodDateCol =
    opts.periodDate === null
      ? null
      : opts.periodDate !== undefined
        ? ident(opts.periodDate)
        : opts.tieBreak !== undefined && opts.latestPeriod !== true
          ? null
          : ident("period_date");
  if (opts.latestPeriod === true && periodDateCol === null) {
    fail("E-TYPE", "macro.vintageAsOf({ latestPeriod: true }) requires a periodDate column (cannot combine with periodDate: null).");
  }
  const useLatestPeriod = opts.latestPeriod ?? (periodDateCol !== null);

  const tieBreak =
    opts.tieBreak !== undefined
      ? opts.tieBreak === "unique"
        ? "unique"
        : Array.isArray(opts.tieBreak)
          ? opts.tieBreak.map(ident)
          : ident(opts.tieBreak as string)
      : opts.periodDate === null
        ? "unique"
        : ident(opts.periodDate ?? "period_date");

  const explicitBy = opts.by !== undefined ? byListOf(opts.by) : undefined;
  return { explicitAsOf, explicitBy, how, allowExact, vintagePolicy, periodDateCol, useLatestPeriod, tieBreak };
}

function buildVintageAsOf<
  L extends AnyFrame,
  R extends AnyFrame,
  const By extends string = never,
  const How extends "left" | "inner" = "left",
  const RS extends string = "_right",
>(
  base: L,
  macroSeries: R,
  opts: VintageAsOfOptions<By, How, RS>,
): Frame<VintageAsOfSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, By, How, RS>> {
  requireFrame(base, "macro.vintageAsOf", "base");
  requireFrame(macroSeries, "macro.vintageAsOf", "macroSeries");
  const { explicitAsOf, explicitBy, how, allowExact, vintagePolicy, periodDateCol, useLatestPeriod, tieBreak } =
    parseVintageAsOfOptions(opts);

  const asOfCol = resolveTimeCol(base, explicitAsOf, "date");
  const rightRolesInit = safeRoles(macroSeries);
  const rightAnnotatedKnownAtInit =
    rightRolesInit?.roles.knownAt !== undefined && !rightRolesInit.inferred.includes("knownAt")
      ? rightRolesInit.roles.knownAt.column
      : undefined;
  const publishedAtCol =
    opts.publishedAt !== undefined
      ? ident(opts.publishedAt)
      : (rightAnnotatedKnownAtInit ?? resolveTimeCol(macroSeries, undefined, "published_at"));

  const byList =
    explicitBy !== undefined
      ? explicitBy
      : (() => {
          const baseKeys = nonInferredEntityKeys(base);
          const rightCols = frameColsOf(macroSeries);
          if (baseKeys && (rightCols.length === 0 || baseKeys.every((k) => hasColNamed(macroSeries, k)))) {
            return [...baseKeys];
          }
          const rightKeys = nonInferredEntityKeys(macroSeries);
          const baseCols = frameColsOf(base);
          if (rightKeys && (baseCols.length === 0 || rightKeys.every((k) => hasColNamed(base, k)))) {
            return [...rightKeys];
          }
          return [];
        })();

  requireCol(base, asOfCol, { caller: "macro.vintageAsOf", label: "asOf" });
  requireCol(macroSeries, publishedAtCol, { caller: "macro.vintageAsOf", label: "publishedAt" });
  for (const c of byList) {
    requireCol(base, c, { caller: "macro.vintageAsOf", label: "by" });
    requireCol(macroSeries, c, { caller: "macro.vintageAsOf", label: "by" });
  }
  if (periodDateCol !== null) {
    requireCol(macroSeries, periodDateCol, { caller: "macro.vintageAsOf", label: "periodDate" });
  }
  if (tieBreak !== "unique") {
    const tbList = Array.isArray(tieBreak) ? tieBreak : [tieBreak];
    const tbLabel = opts.tieBreak !== undefined ? "tieBreak" : "periodDate";
    for (const c of tbList) requireCol(macroSeries, c, { caller: "macro.vintageAsOf", label: tbLabel });
  }

  let leftFrame = base.untyped();
  const leftRoles = safeRoles(leftFrame);
  if (leftRoles !== undefined) {
    const leftHasAnnotatedTime =
      (leftRoles.roles.eventTime !== undefined && !leftRoles.inferred.includes("eventTime")) ||
      (leftRoles.roles.knownAt !== undefined && !leftRoles.inferred.includes("knownAt"));
    if (!leftHasAnnotatedTime || leftRoles.roles.eventTime === asOfCol) {
      leftFrame = withOptionalRoles(leftFrame, { eventTime: asOfCol });
    }
  }

  let rightFrame = macroSeries.untyped();
  const rightRoles = safeRoles(rightFrame);
  const rightAnnotatedRec =
    rightRoles?.roles.recordedAt !== undefined && !rightRoles.inferred.includes("recordedAt")
      ? rightRoles.roles.recordedAt.column
      : undefined;
  const recRightCol =
    opts.recordedAt !== undefined
      ? ident(opts.recordedAt)
      : rightAnnotatedRec;
  if (opts.recordedAt !== undefined) {
    requireCol(macroSeries, recRightCol!, { caller: "macro.vintageAsOf", label: "recordedAt" });
  }
  if (opts.recordedAsOf !== undefined && recRightCol === undefined) {
    fail("E-TYPE", "macro.vintageAsOf({ recordedAsOf }) requires a recordedAt column on macroSeries (via option or annotated recordedAt role).");
  }

  if (rightRoles !== undefined) {
    const rightHasAnnotatedKnownAt =
      rightRoles.roles.knownAt !== undefined && !rightRoles.inferred.includes("knownAt");
    const needRecRole = recRightCol !== undefined && rightAnnotatedRec !== recRightCol;
    if (!rightHasAnnotatedKnownAt || needRecRole) {
      rightFrame = withOptionalRoles(rightFrame, {
        ...(!rightHasAnnotatedKnownAt
          ? {
              knownAt: Object.freeze({ column: publishedAtCol }),
              ...(rightRoles.roles.eventTime === undefined || rightRoles.inferred.includes("eventTime")
                ? { eventTime: publishedAtCol }
                : {}),
              assumptions: Object.freeze([
                "macro.vintageAsOf: auto-annotated knownAt on unannotated macroSeries table",
              ]),
            }
          : {}),
        ...(needRecRole ? { recordedAt: Object.freeze({ column: recRightCol! }) } : {}),
      });
    }
  }

  let asofRecordedAt:
    | { readonly left: string; readonly right: string; readonly allowExact: boolean }
    | { readonly right: string; readonly cutoff: unknown; readonly allowExact: boolean }
    | undefined;
  let staticRecCutoff: unknown;

  if (recRightCol !== undefined && vintagePolicy === "strict") {
    if (opts.recordedAsOf !== undefined) {
      if (typeof opts.recordedAsOf === "string") {
        const recLeftCol = ident(opts.recordedAsOf);
        requireCol(base, recLeftCol, { caller: "macro.vintageAsOf", label: "recordedAsOf" });
        const leftAnnotatedRec =
          leftRoles?.roles.recordedAt !== undefined && !leftRoles.inferred.includes("recordedAt")
            ? leftRoles.roles.recordedAt.column
            : undefined;
        if (leftAnnotatedRec === undefined) {
          leftFrame = withOptionalRoles(leftFrame, { recordedAt: Object.freeze({ column: recLeftCol }) });
        }
        asofRecordedAt = { left: recLeftCol, right: recRightCol, allowExact };
      } else {
        staticRecCutoff = opts.recordedAsOf;
        asofRecordedAt = { right: recRightCol, cutoff: opts.recordedAsOf, allowExact };
      }
    } else if (opts.recordedAt !== undefined || leftRoles?.roles.recordedAt !== undefined) {
      const recLeftCol =
        leftRoles?.roles.recordedAt !== undefined && !leftRoles.inferred.includes("recordedAt")
          ? leftRoles.roles.recordedAt.column
          : asOfCol;
      asofRecordedAt = { left: recLeftCol, right: recRightCol, allowExact };
    }
  }

  if (useLatestPeriod && periodDateCol !== null) {
    // When a static recordedAsOf cutoff is active, filter rightFrame before computing the latestPeriod frontier
    // so post-cutoff backfilled vintages cannot distort cumMax(periodDate).
    if (staticRecCutoff !== undefined && recRightCol !== undefined) {
      rightFrame = rightFrame.filter((r) =>
        allowExact
          ? r[recRightCol]!.le(staticRecCutoff as never)
          : r[recRightCol]!.lt(staticRecCutoff as never),
      );
    }
    const rRolesNow = safeRoles(rightFrame);
    if (rRolesNow !== undefined) {
      const existingEntities = rRolesNow.roles.entityKeys;
      const entitiesMatchBy =
        existingEntities === undefined || existingEntities.every((k) => byList.includes(k));
      const hasUniqueOnPub =
        rRolesNow.roles.uniqueOrder === true &&
        rRolesNow.roles.eventTime === publishedAtCol &&
        entitiesMatchBy;
      const frontierKeys = [...new Set([...byList, publishedAtCol, periodDateCol])];
      if (!hasUniqueOnPub) {
        if (entitiesMatchBy && periodDateCol !== publishedAtCol && rRolesNow.roles.eventTime === publishedAtCol) {
          rightFrame = withOptionalRoles(rightFrame, {
            ...(byList.length > 0 ? { entityKeys: Object.freeze([...byList]) } : {}),
            eventTime: publishedAtCol,
            tieBreakSeq: periodDateCol,
          });
        } else {
          rightFrame = rightFrame.expect(law.unique(...(frontierKeys as [string, ...string[]])), { assume: true });
        }
      }
    }

    const sMaxPeriod = "__macro_va_max_period";
    const orderKeys =
      periodDateCol === publishedAtCol
        ? [asc(publishedAtCol)]
        : [asc(publishedAtCol), desc(periodDateCol)];
    const cumScope = {
      ...(byList.length > 0 ? { by: byList } : {}),
      orderBy: orderKeys,
    };
    rightFrame = rightFrame
      .assign((r) => ({
        [sMaxPeriod]: (
          r[periodDateCol]! as unknown as {
            max(): { cum(scope: unknown): MacroFloatExpr };
          }
        )
          .max()
          .cum(cumScope),
      }))
      .filter((r) => r[periodDateCol!]!.ge(r[sMaxPeriod]!))
      .drop(sMaxPeriod);
  }

  let joined = leftFrame.asofJoin(rightFrame, {
    ...(byList.length > 0 ? { on: byList } : {}),
    time: [asOfCol, publishedAtCol],
    direction: "backward",
    how,
    allowExact,
    tieBreak,
    ...(asofRecordedAt !== undefined ? { recordedAt: asofRecordedAt as never } : {}),
    ...(opts.tolerance !== undefined ? { tolerance: opts.tolerance } : {}),
    ...(opts.suffix !== undefined ? { suffix: opts.suffix } : {}),
  });

  if (recRightCol !== undefined && vintagePolicy === "allowBackfill") {
    joined = withOptionalRoles(joined, {
      assumptions: Object.freeze([
        "macro.vintageAsOf: vintagePolicy=allowBackfill permits historical backfills with later recordedAt",
      ]),
    });
  }

  return joined.typed<VintageAsOfSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, By, How, RS>>();
}

type VintageAsOfDefaultBy<L, R> =
  [EntityKeysOfFrame<L>] extends [never]
    ? [EntityKeysOfFrame<R>] extends [never]
      ? never
      : EntityKeysOfFrame<R> extends keyof SchemaOfFrame<L>
        ? EntityKeysOfFrame<R>
        : never
    : EntityKeysOfFrame<L> extends keyof SchemaOfFrame<R>
      ? EntityKeysOfFrame<L>
      : [EntityKeysOfFrame<R>] extends [never]
        ? never
        : EntityKeysOfFrame<R> extends keyof SchemaOfFrame<L>
          ? EntityKeysOfFrame<R>
          : never;

export interface VintageAsOfFn {
  <
    L extends FrameLike,
    R extends MatchingFrame<L>,
    const How extends "left" | "inner" = "left",
    const RS extends string = "_right",
  >(
    base: L,
    macroSeries: R,
    opts: VintageAsOfOptions<never, How, RS> & { readonly by: readonly [] },
  ): SameFrame<L, VintageAsOfSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, never, How, RS>>;
  <
    L extends FrameLike,
    R extends MatchingFrame<L>,
    const By extends string = never,
    const How extends "left" | "inner" = "left",
    const RS extends string = "_right",
  >(
    base: L,
    macroSeries: R,
    opts?: VintageAsOfOptions<By, How, RS>,
  ): SameFrame<
    L,
    VintageAsOfSchema<
      SchemaOfFrame<L>,
      SchemaOfFrame<R>,
      [By] extends [never] ? VintageAsOfDefaultBy<L, R> : By,
      How,
      RS
    >
  >;
  <
    R extends FrameLike,
    const By extends string = never,
    const How extends "left" | "inner" = "left",
    const RS extends string = "_right",
  >(
    macroSeries: R,
    opts?: VintageAsOfOptions<By, How, RS>,
  ): R extends { readonly sql: unknown }
    ? <S extends Schema>(base: Frame<S>) => Frame<VintageAsOfSchema<S, SchemaOfFrame<R>, By, How, RS>>
    : <S extends Schema>(base: LocalFrame<S>) => LocalFrame<VintageAsOfSchema<S, SchemaOfFrame<R>, By, How, RS>>;
}

/**
 * Point-in-time alignment of a market/panel frame `base` (ordered by `asOf`/`on`, default annotated `eventTime` or `"date"`) with a bitemporal
 * macro vintage table `macroSeries` carrying `publishedAt` (default annotated `knownAt`/`eventTime` or `"published_at"`) and optional `periodDate`
 * (default `"period_date"`). Supports both direct `macro.vintageAsOf(base, macroSeries, opts?)` and curried `base.pipe(macro.vintageAsOf(macroSeries, opts?))` (decision 0190).
 *
 * When `latestPeriod` is enabled (default `true` whenever `periodDate` is active), filters `macroSeries` to its
 * causal monotone reference-period frontier (`periodDate >= cumMax(periodDate)` ordered by `publishedAt` ASC,
 * `periodDate` DESC) before `asofJoin`, so an out-of-order revision to an older historical period (e.g. `2024-Q1`
 * revised on `2025-02-15`) never overwrites an already-published newer period (`2024-Q4` released on `2025-02-01`),
 * while revisions to the current latest period and new releases are picked up immediately.
 *
 * Pass `strictBefore: true` on daily `Date` panels to require `publishedAt < asOf` (`allowExact: false`) and
 * eliminate same-day intraday release lookahead. Guarantees zero revision lookahead and passes `checkCausal()`.
 */
export const vintageAsOf: VintageAsOfFn = /* @__PURE__ */ takes(
  "macro.vintageAsOf",
  "3 on asOf publishedAt periodDate latestPeriod recordedAt recordedAsOf vintagePolicy by tolerance allowExact strictBefore how tieBreak suffix",
  ((...args: unknown[]): unknown => {
    if (args.length === 0) {
      requireFrame(undefined, "macro.vintageAsOf", "base");
    }
    if (args.length === 1) {
      requireFrame(args[0], "macro.vintageAsOf", "macroSeries");
      return (base: AnyFrame) => buildVintageAsOf(base, args[0] as AnyFrame, {});
    }
    if (args.length === 2) {
      if (isFrameLike(args[1])) {
        return buildVintageAsOf(args[0] as AnyFrame, args[1], {});
      }
      if (args[1] === undefined || isPlainRecord(args[1])) {
        requireFrame(args[0], "macro.vintageAsOf", "macroSeries");
        const opts = given(args[1], "macro.vintageAsOf", ...VINTAGE_ASOF_KEYS) as VintageAsOfOptions;
        parseVintageAsOfOptions(opts);
        return (base: AnyFrame) => buildVintageAsOf(base, args[0] as AnyFrame, opts);
      }
      requireFrame(args[1], "macro.vintageAsOf", "macroSeries");
    }
    return buildVintageAsOf(args[0] as AnyFrame, args[1] as AnyFrame, (args[2] ?? {}) as VintageAsOfOptions);
  }) as (...args: never[]) => unknown,
) as unknown as VintageAsOfFn;

/**
 * Role preset for FRED/ALFRED-style bitemporal vintage tables: sets `eventTime` and `knownAt` to `publishedAt`
 * (default `"published_at"`), optional `recordedAt` (`#512`), `entityKeys` (default `["series_id"]`), and
 * `uniqueOrder` (default `true`).
 */
export const vintageRoles: (opts?: VintageRolesOptions) => ScopedRoles<never> = /* @__PURE__ */ takes(
  "macro.vintageRoles",
  "1 publishedAt recordedAt entityKeys uniqueOrder value unit",
  (opts: VintageRolesOptions = {}): ScopedRoles<never> => {
    const publishedAt = ident(opts.publishedAt ?? "published_at");
    const recordedAt = opts.recordedAt !== undefined ? ident(opts.recordedAt) : undefined;
    const entityKeys = opts.entityKeys !== undefined ? byListOf(opts.entityKeys) : ["series_id"];
    if (entityKeys.length === 0) fail("E-TYPE", "macro.vintageRoles({ entityKeys }) must be non-empty when provided.");
    const uniqueOrder = opts.uniqueOrder ?? true;
    const measures: (readonly [string, Measure])[] = [];
    if (opts.value !== undefined) {
      measures.push(
        Object.freeze([
          ident(opts.value),
          Object.freeze({
            kind: "nonAdditive" as const,
            ...(opts.unit !== undefined ? { unit: opts.unit } : {}),
            reason: "Macro vintage observations are point-in-time rates or indices and cannot be summed across vintages.",
          }),
        ] as const),
      );
    }
    return Object.freeze({
      eventTime: publishedAt,
      knownAt: Object.freeze({ column: publishedAt }),
      ...(recordedAt !== undefined ? { recordedAt: Object.freeze({ column: recordedAt }) } : {}),
      entityKeys: Object.freeze(entityKeys),
      ...(uniqueOrder ? { uniqueOrder: true as const } : {}),
      ...(measures.length > 0 ? { measures: Object.freeze(measures) } : {}),
    }) as unknown as ScopedRoles<never>;
  },
);

/**
 * Role preset for sovereign and corporate balance-sheet / income-statement tables:
 * - `stocks` -> `snapshot` (cannot be summed across periods; `rollup()` uses `last()` per `entityKeys`)
 * - `flows` -> `additive` (summed across periods and entities)
 * - `ratios` -> `ratio` (`rollup()` recomputes `sum(numerator) / sum(denominator)`)
 * - `nonAdditive` -> `nonAdditive`
 * - `recordedAt` -> optional dual-clock system-recording timestamp (`#512`)
 * - `currencyColumn` -> enforces `L12` currency safety on every declared measure.
 */
export const balanceSheetRoles: (opts: BalanceSheetRolesOptions) => ScopedRoles<never> = /* @__PURE__ */ takes(
  "macro.balanceSheetRoles",
  "1 eventTime recordedAt entityKeys uniqueOrder stocks flows ratios nonAdditive currencyColumn currency unit",
  (opts: BalanceSheetRolesOptions): ScopedRoles<never> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.balanceSheetRoles() takes an options record.");
    const eventTime = ident(opts.eventTime ?? "date");
    const recordedAt = opts.recordedAt !== undefined ? ident(opts.recordedAt) : undefined;
    const entityKeys = opts.entityKeys !== undefined ? byListOf(opts.entityKeys) : ["entity"];
    if (entityKeys.length === 0) fail("E-TYPE", "macro.balanceSheetRoles({ entityKeys }) must contain at least one column.");
    const uniqueOrder = opts.uniqueOrder ?? true;
    const currencyCol = opts.currencyColumn !== undefined ? ident(opts.currencyColumn) : undefined;
    const commonCurrency = {
      ...(opts.currency !== undefined ? { currency: opts.currency } : {}),
      ...(currencyCol !== undefined ? { currencyColumn: currencyCol } : {}),
    };
    const commonUnit = opts.unit !== undefined ? { unit: opts.unit } : {};

    const seen = new Set<string>();
    const measures: (readonly [string, Measure])[] = [];
    const addMeasure = (col: string, measure: Measure): void => {
      const c = ident(col);
      if (seen.has(c)) fail("E-TYPE", `macro.balanceSheetRoles() declared column ${JSON.stringify(c)} more than once.`);
      seen.add(c);
      measures.push(Object.freeze([c, Object.freeze(measure)] as const));
    };

    const requireStringArray = (val: unknown, label: string): readonly string[] => {
      if (val === undefined) return [];
      if (!Array.isArray(val)) {
        fail("E-TYPE", `macro.balanceSheetRoles({ ${label} }) must be an array of column names.`);
      }
      for (let i = 0; i < val.length; i++) {
        if (typeof val[i] !== "string") {
          fail("E-TYPE", `macro.balanceSheetRoles({ ${label}[${i}] }) must be a string column name, got ${val[i] === null ? "null" : typeof val[i]}.`);
        }
      }
      return val as readonly string[];
    };
    if (opts.ratios !== undefined && !Array.isArray(opts.ratios)) {
      fail("E-TYPE", "macro.balanceSheetRoles({ ratios }) must be an array of { column, numerator, denominator, scale? }.");
    }

    for (const s of requireStringArray(opts.stocks, "stocks")) {
      addMeasure(s, {
        kind: "snapshot",
        entityKey: Object.freeze([...entityKeys]),
        ...commonUnit,
        ...commonCurrency,
      });
    }
    for (const f of requireStringArray(opts.flows, "flows")) {
      addMeasure(f, {
        kind: "additive",
        ...commonUnit,
        ...commonCurrency,
      });
    }
    for (const r of opts.ratios ?? []) {
      if (!r || typeof r !== "object" || Array.isArray(r)) fail("E-TYPE", "macro.balanceSheetRoles({ ratios }) entries must be { column, numerator, denominator, scale? }.");
      given(r, "macro.balanceSheetRoles({ ratios })", "column", "numerator", "denominator", "scale");
      if (typeof r.column !== "string" || typeof r.numerator !== "string" || typeof r.denominator !== "string") {
        fail("E-TYPE", "macro.balanceSheetRoles({ ratios }) entries must provide string column, numerator, and denominator names.");
      }
      if (r.scale !== undefined && (typeof r.scale !== "number" || !Number.isFinite(r.scale) || r.scale <= 0)) {
        fail("E-TYPE", `macro.balanceSheetRoles() ratio ${JSON.stringify(r.column)} scale must be a positive finite number.`);
      }
      addMeasure(r.column, {
        kind: "ratio",
        numerator: ident(r.numerator),
        denominator: ident(r.denominator),
        ...(r.scale !== undefined ? { scale: r.scale } : {}),
        ...(currencyCol !== undefined ? { currencyColumn: currencyCol } : {}),
      });
    }
    for (const n of requireStringArray(opts.nonAdditive, "nonAdditive")) {
      addMeasure(n, {
        kind: "nonAdditive",
        ...commonUnit,
        ...commonCurrency,
        reason: "Rates, yields, and price indices are non-additive across periods or entities.",
      });
    }

    return Object.freeze({
      eventTime,
      ...(recordedAt !== undefined ? { recordedAt: Object.freeze({ column: recordedAt }) } : {}),
      entityKeys: Object.freeze(entityKeys),
      ...(uniqueOrder ? { uniqueOrder: true as const } : {}),
      ...(measures.length > 0 ? { measures: Object.freeze(measures) } : {}),
    }) as unknown as ScopedRoles<never>;
  },
);

/**
 * Calendar period-end snapshot helper leveraging `#510` (`lastDayOfMonth`, `isEndOfMonth`, `addMonths`, `startOfQuarter`):
 * aligns daily or irregular observations to month-end (`period: "month"`, default) or quarter-end (`period: "quarter"`)
 * calendar dates emitted as `as` (default `"period_end"`).
 * - `mode: "last"` (default): selects the latest observation per `(by..., period_end)` via `latestBy` (handles trading calendars).
 * - `mode: "exact"`: filters strictly to rows falling on the exact calendar period-end date.
 */
export const periodEndSnapshot: {
  <F extends FrameLike, const As extends string = "period_end">(
    frame: F,
    opts?: PeriodEndSnapshotOptions<SchemaOfFrame<F>, As>,
  ): SameFrame<F, PeriodEndSnapshotSchema<SchemaOfFrame<F>, As>>;
  <S extends Schema = DynamicSchema, const As extends string = "period_end">(
    opts?: PeriodEndSnapshotOptions<S, As>,
  ): FrameFn<S, PeriodEndSnapshotSchema<S, As>>;
} = /* @__PURE__ */ dualFrame(
  "macro.periodEndSnapshot",
  "on time period mode by tz as tieBreak",
  <
    S extends Schema = DynamicSchema,
    const As extends string = "period_end",
  >(
    opts: PeriodEndSnapshotOptions<S, As> = {},
  ): FrameFn<S, PeriodEndSnapshotSchema<S, As>> => {
    const explicitTime = resolveTimeAlias(opts.on as string | undefined, opts.time as string | undefined, "macro.periodEndSnapshot", "time");
    const period = opts.period ?? "month";
    if (period !== "month" && period !== "quarter") {
      fail("E-TYPE", `macro.periodEndSnapshot({ period }) must be "month" or "quarter", got ${JSON.stringify(period)}.`);
    }
    const mode = opts.mode ?? "last";
    if (mode !== "last" && mode !== "exact") {
      fail("E-TYPE", `macro.periodEndSnapshot({ mode }) must be "last" or "exact", got ${JSON.stringify(mode)}.`);
    }
    const tz = requireTz(opts.tz, "macro.periodEndSnapshot");
    const outCol = ident(opts.as ?? "period_end");
    if (opts.by !== undefined) byListOf(opts.by);
    const tieBreakList = byListOf(opts.tieBreak);

    return ((frame: Frame<S>) => {
      requireFrame(frame, "macro.periodEndSnapshot");
      const timeCol = resolveTimeCol(frame, explicitTime, "date");
      const timeRt = requireTemporalCol(frame, timeCol, "macro.periodEndSnapshot", "time");
      const byList = resolveByRole(frame, opts.by as string | readonly string[] | undefined, [outCol]);
      for (const c of byList) requireCol(frame, c, { caller: "macro.periodEndSnapshot", label: "by" });
      for (const c of tieBreakList) requireCol(frame, c, { caller: "macro.periodEndSnapshot", label: "tieBreak" });

      let cur = frame.untyped().filter((r) => r[timeCol]!.notNull());

      if (mode === "exact") {
        cur = cur
          .filter((r) => isPeriodEndExpr(r[timeCol]!, period, timeRt, tz))
          .assign((r) => ({
            [outCol]: periodEndDateExpr(r[timeCol]!, period, timeRt, tz),
          }));
        const roled = withOptionalRoles(cur, {
          eventTime: outCol,
          ...(byList.length > 0 ? { entityKeys: Object.freeze([...byList]) } : {}),
        });
        const sortCols = [...byList, outCol, ...(timeCol !== outCol ? [timeCol] : [])].map((c) => asc(c));
        return sortBySpecs(roled, sortCols).typed<PeriodEndSnapshotSchema<S, As>>();
      }

      const withPeriod = cur.assign((r) => ({
        [outCol]: periodEndDateExpr(r[timeCol]!, period, timeRt, tz),
      }));

      const keyCols = [...byList.filter((c) => c !== outCol), outCol];
      const orderCols = (
        tieBreakList.length > 0
          ? [timeCol, ...tieBreakList.filter((c) => c !== timeCol)]
          : resolveOrderSpec(frame, timeCol)
      ).map((c) => asc(c));
      const picked = withPeriod.latestBy({ key: keyCols, orderBy: orderCols });

      const roled = withOptionalRoles(picked, {
        eventTime: outCol,
        ...(byList.length > 0 ? { entityKeys: Object.freeze([...byList]) } : {}),
        uniqueOrder: true as const,
      });

      return sortBySpecs(roled, keyCols.map((c) => asc(c))).typed<PeriodEndSnapshotSchema<S, As>>();
    }) as FrameFn<S, PeriodEndSnapshotSchema<S, As>>;
  },
);

// ---------------------------------------------------------------------------
// 2. Growth x Inflation Regimes & Surprises (spec/financial-packs.md §4.2)
// ---------------------------------------------------------------------------

/**
 * Causal macro surprise and trailing z-score transform:
 * - `<prefix>surprise = actual - expected` (or `actual - trailingMean` over `rows` strictly preceding bars when `expected` is omitted)
 * - `<prefix>surprise_z = (surprise - trailingMean(surprise)) / trailingStd(surprise)` over `rows` observations (`NULL` if std <= 0 or < `minPeriods`).
 *
 * Certified causal by `checkCausal()`.
 */
export const macroSurprise: {
  <
    F extends FrameLike,
    const A extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const E extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const Prefix extends string = "",
  >(
    frame: F,
    opts: MacroSurpriseOptions<SchemaOfFrame<F>, A, E, Prefix>,
  ): SameFrame<F, MacroSurpriseSchema<SchemaOfFrame<F>, Prefix>>;
  <
    S extends Schema = DynamicSchema,
    const A extends NumericKey<S> = NumericKey<S>,
    const E extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
  >(
    opts: MacroSurpriseOptions<S, A, E, Prefix>,
  ): FrameFn<S, MacroSurpriseSchema<S, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "macro.macroSurprise",
  "actual expected on by orderBy rows minPeriods ddof prefix",
  <
    S extends Schema = DynamicSchema,
    const A extends NumericKey<S> = NumericKey<S>,
    const E extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
  >(
    opts: MacroSurpriseOptions<S, A, E, Prefix>,
  ): FrameFn<S, MacroSurpriseSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.macroSurprise() takes an options record.");
    assertNoOnAndOrderBy("macro.macroSurprise", opts.on, opts.orderBy);
    const actualCol = ident(opts.actual);
    const expectedCol = opts.expected !== undefined ? ident(opts.expected) : undefined;
    const rows = opts.rows ?? 12;
    if (!Number.isSafeInteger(rows) || rows < 2) {
      fail("E-TYPE", `macro.macroSurprise({ rows }) must be an integer >= 2, got ${String(rows)}.`);
    }
    const minPeriods = opts.minPeriods ?? Math.min(3, rows);
    if (!Number.isSafeInteger(minPeriods) || minPeriods < 2) {
      fail("E-TYPE", `macro.macroSurprise({ minPeriods }) must be an integer >= 2, got ${String(minPeriods)}.`);
    }
    const ddof = opts.ddof ?? 1;
    if (ddof !== 0 && ddof !== 1) {
      fail("E-TYPE", `macro.macroSurprise({ ddof }) must be 0 or 1, got ${String(ddof)}.`);
    }
    const byList = byListOf(opts.by);
    const onCol = opts.on !== undefined ? ident(opts.on as string) : undefined;
    const prefix = requirePrefix(opts.prefix, "macro.macroSurprise");
    const surpriseCol = ident(`${prefix}surprise`);
    const zCol = ident(`${prefix}surprise_z`);

    const sLag = "__macro_ms_lag1";
    const sExp = "__macro_ms_exp";
    const sMean = "__macro_ms_mean";
    const sStd = "__macro_ms_std";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "macro.macroSurprise");
      requireCol(frame, actualCol, { numeric: true, caller: "macro.macroSurprise", label: "actual" });
      if (expectedCol !== undefined) requireCol(frame, expectedCol, { numeric: true, caller: "macro.macroSurprise", label: "expected" });
      for (const c of byList) requireCol(frame, c, { caller: "macro.macroSurprise", label: "by" });
      if (onCol !== undefined) requireCol(frame, onCol, { caller: "macro.macroSurprise", label: "on" });
      const u = frame.untyped();
      const orderSpec = resolvePackOrder(frame, opts.orderBy, onCol);
      const baseScope = {
        ...byScopeOf(opts.by as string | readonly string[] | undefined),
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
      };
      const rollOpts = {
        rows,
        ...baseScope,
        minPeriods,
      };

      let withSurprise: Frame<DynamicSchema>;
      if (expectedCol !== undefined) {
        withSurprise = u.assign((r) => {
          const act = r[actualCol]!.cast(t.Float64).nanToNull();
          const exp = r[expectedCol]!.cast(t.Float64).nanToNull();
          return {
            [surpriseCol]: act.sub(exp),
          };
        });
      } else {
        withSurprise = u
          .assign((r) => ({
            [sLag]: r[actualCol]!.cast(t.Float64).nanToNull().shift(1, baseScope as never),
          }))
          .assign((r) => ({
            [sExp]: r[sLag]!.cast(t.Float64).mean().roll({ rows, ...baseScope, minPeriods: 1 } as never),
          }))
          .assign((r) => {
            const act = r[actualCol]!.cast(t.Float64).nanToNull();
            const exp = r[sExp]!.cast(t.Float64);
            return {
              [surpriseCol]: when([[act.notNull().and(exp.notNull()), act.sub(exp)]], null),
            };
          })
          .drop(sLag, sExp);
      }

      const out = withSurprise
        .assign((r) => ({
          [sMean]: r[surpriseCol]!.cast(t.Float64).mean().roll(rollOpts as never),
          [sStd]: r[surpriseCol]!.cast(t.Float64).std({ ddof }).roll(rollOpts as never),
        }))
        .assign((r) => {
          const surp = r[surpriseCol]!.cast(t.Float64);
          const mean = r[sMean]!.cast(t.Float64);
          const std = r[sStd]!.cast(t.Float64);
          const ok = surp.notNull().and(mean.notNull()).and(std.notNull()).and(std.gt(0));
          return {
            [zCol]: when([[ok, surp.sub(mean).div(std)]], null),
          };
        })
        .drop(sMean, sStd);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([surpriseCol, nonAdditiveRole("Macro release surprise cannot be summed or averaged across releases.")] as const),
          Object.freeze([zCol, nonAdditiveRole("Macro surprise z-score cannot be summed or averaged across releases.")] as const),
        ]),
      }).typed<MacroSurpriseSchema<S, Prefix>>();
    }) as FrameFn<S, MacroSurpriseSchema<S, Prefix>>;
  },
);

/**
 * 2x2 growth x inflation regime classifier relative to `growthThreshold` (default `0`)
 * and `inflationThreshold` (default `0`):
 * - `"reflation"`: `growth >= growthThreshold && inflation >= inflationThreshold`
 * - `"goldilocks"`: `growth >= growthThreshold && inflation < inflationThreshold`
 * - `"stagflation"`: `growth < growthThreshold && inflation >= inflationThreshold`
 * - `"deflation"`: `growth < growthThreshold && inflation < inflationThreshold`
 * - `NULL` if either signal (or threshold) is `NULL` or `NaN`.
 */
export const macroQuadrant: (opts: MacroQuadrantOptions) => Expr<TStr, true> = /* @__PURE__ */ takes(
  "macro.macroQuadrant",
  "1 growth inflation growthThreshold inflationThreshold",
  (opts: MacroQuadrantOptions): Expr<TStr, true> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.macroQuadrant() takes an options record.");
    const g = asFloatExpr(opts.growth, "growth");
    const inf = asFloatExpr(opts.inflation, "inflation");
    const tg =
      opts.growthThreshold !== undefined
        ? asFloatExpr(opts.growthThreshold, "growthThreshold")
        : (lit(0, t.Float64) as unknown as MacroFloatExpr);
    const ti =
      opts.inflationThreshold !== undefined
        ? asFloatExpr(opts.inflationThreshold, "inflationThreshold")
        : (lit(0, t.Float64) as unknown as MacroFloatExpr);

    const valid = g.notNull().and(inf.notNull()).and(tg.notNull()).and(ti.notNull());
    return when(
      [
        [valid.and(g.ge(tg)).and(inf.ge(ti)), lit("reflation", t.String)],
        [valid.and(g.ge(tg)).and(inf.lt(ti)), lit("goldilocks", t.String)],
        [valid.and(g.lt(tg)).and(inf.ge(ti)), lit("stagflation", t.String)],
        [valid.and(g.lt(tg)).and(inf.lt(ti)), lit("deflation", t.String)],
      ],
      null,
    ) as unknown as Expr<TStr, true>;
  },
);

/**
 * Group a return panel by `regime` (and optional `by` keys) and compute per-regime performance attribution:
 * `<prefix>obs`, `<prefix>hit_rate`, `<prefix>ann_return`, `<prefix>cagr` (geometric `exp(mean(ln(1 + r)) * annualize) - 1`,
 * guarded for `1 + r > 0`), `<prefix>ann_vol`, and `<prefix>sharpe`.
 * When `minPeriods > 1` (alias `minObs`), metrics (except `<prefix>obs`) emit `NULL` for regime groups with fewer observations.
 */
export const regimeAttribution: {
  <
    F extends FrameLike,
    const Regime extends keyof SchemaOfFrame<F> & string = keyof SchemaOfFrame<F> & string,
    const Prefix extends string = "",
  >(
    frame: F,
    opts: RegimeAttributionOptions<SchemaOfFrame<F>, Regime, never, Prefix> & { readonly by: readonly [] },
  ): SameFrame<F, RegimeAttributionSchema<SchemaOfFrame<F>, Regime, never, Prefix>>;
  <
    F extends FrameLike,
    const Regime extends keyof SchemaOfFrame<F> & string = keyof SchemaOfFrame<F> & string,
    const By extends keyof SchemaOfFrame<F> & string = never,
    const Prefix extends string = "",
  >(
    frame: F,
    opts: RegimeAttributionOptions<SchemaOfFrame<F>, Regime, By, Prefix>,
  ): SameFrame<
    F,
    RegimeAttributionSchema<
      SchemaOfFrame<F>,
      Regime,
      [By] extends [never] ? Exclude<keyof SchemaOfFrame<F> & EntityKeysOfFrame<F>, Regime> : By,
      Prefix
    >
  >;
  <
    S extends Schema = DynamicSchema,
    const Regime extends keyof S & string = keyof S & string,
    const By extends keyof S & string = never,
    const Prefix extends string = "",
  >(
    opts: RegimeAttributionOptions<S, Regime, By, Prefix>,
  ): FrameFn<S, RegimeAttributionSchema<S, Regime, By, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "macro.regimeAttribution",
  "regime returns by annualize riskFree ddof dropNull minPeriods minObs prefix",
  <
    S extends Schema = DynamicSchema,
    const Regime extends keyof S & string = keyof S & string,
    const By extends keyof S & string = never,
    const Prefix extends string = "",
  >(
    opts: RegimeAttributionOptions<S, Regime, By, Prefix>,
  ): FrameFn<S, RegimeAttributionSchema<S, Regime, By, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.regimeAttribution() takes an options record.");
    if (opts.minPeriods !== undefined && opts.minObs !== undefined) {
      fail("E-TYPE", "macro.regimeAttribution() accepts at most one of `minPeriods` or `minObs`.");
    }
    const regimeCol = ident(opts.regime);
    const retCol = ident(opts.returns);
    if (opts.by !== undefined) byListOf(opts.by);
    const annualize = opts.annualize ?? 252;
    if (typeof annualize !== "number" || !Number.isFinite(annualize) || annualize <= 0) {
      fail("E-TYPE", `macro.regimeAttribution({ annualize }) must be a positive finite number, got ${String(annualize)}.`);
    }
    const rf = opts.riskFree ?? 0;
    if (typeof rf !== "number" || !Number.isFinite(rf)) {
      fail("E-TYPE", `macro.regimeAttribution({ riskFree }) must be a finite number, got ${String(rf)}.`);
    }
    const ddof = opts.ddof ?? 1;
    if (ddof !== 0 && ddof !== 1) {
      fail("E-TYPE", `macro.regimeAttribution({ ddof }) must be 0 or 1, got ${String(ddof)}.`);
    }
    const dropNull = opts.dropNull ?? true;
    const minPeriods = opts.minPeriods ?? opts.minObs ?? 1;
    if (!Number.isSafeInteger(minPeriods) || minPeriods < 1) {
      const optName = opts.minPeriods !== undefined ? "minPeriods" : "minObs";
      fail("E-TYPE", `macro.regimeAttribution({ ${optName} }) must be an integer >= 1, got ${String(minPeriods)}.`);
    }
    const prefix = requirePrefix(opts.prefix, "macro.regimeAttribution");
    const obsCol = ident(`${prefix}obs`);
    const hitCol = ident(`${prefix}hit_rate`);
    const annRetCol = ident(`${prefix}ann_return`);
    const cagrCol = ident(`${prefix}cagr`);
    const annVolCol = ident(`${prefix}ann_vol`);
    const sharpeCol = ident(`${prefix}sharpe`);

    const sqrtAnn = Math.sqrt(annualize);

    const sMean = "__macro_ra_mean";
    const sStd = "__macro_ra_std";
    const sHit = "__macro_ra_hit";
    const sLogMean = "__macro_ra_log_mean";
    const sBadLog = "__macro_ra_bad_log";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "macro.regimeAttribution");
      requireCol(frame, regimeCol, { caller: "macro.regimeAttribution", label: "regime" });
      requireCol(frame, retCol, { numeric: true, caller: "macro.regimeAttribution", label: "returns" });
      const byList = resolveByRole(frame, opts.by as string | readonly string[] | undefined, [regimeCol]);
      for (const c of byList) requireCol(frame, c, { caller: "macro.regimeAttribution", label: "by" });
      const groupKeys = [regimeCol, ...byList];
      let u = frame.untyped();
      if (dropNull) {
        u = u.filter((r) => r[regimeCol]!.notNull().and(r[retCol]!.notNull()));
      }
      const out = u
        .groupBy(groupKeys)
        .agg((r) => {
          const ret = r[retCol]!.cast(t.Float64);
          const pos = when(
            [
              [ret.gt(0), lit(1, t.Float64)],
              [ret.notNull(), lit(0, t.Float64)],
            ],
            null,
          );
          const onePlusR = ret.add(1);
          const safeGross = when([[ret.notNull().and(onePlusR.gt(0)), onePlusR]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
          const logGross = when([[ret.notNull().and(onePlusR.gt(0)), safeGross.ln()]], null);
          const badGross = when([[ret.notNull().and(onePlusR.le(0)), lit(1, t.Int64)]], lit(0, t.Int64));
          return {
            [obsCol]: count(),
            [sMean]: ret.mean(),
            [sStd]: ret.std({ ddof }),
            [sHit]: pos.mean(),
            [sLogMean]: logGross.mean(),
            [sBadLog]: badGross.sum(),
          };
        })
        .assign((r) => {
          const obs = r[obsCol]!.cast(t.Float64);
          const mean = r[sMean]!.cast(t.Float64);
          const std = r[sStd]!.cast(t.Float64);
          const hit = r[sHit]!.cast(t.Float64);
          const logMean = r[sLogMean]!.cast(t.Float64);
          const bad = r[sBadLog]!.cast(t.Int64);
          const excess = rf === 0 ? mean : mean.sub(rf);
          const cagrBase = bad.eq(0).and(logMean.notNull());
          const sharpeBase = mean.notNull().and(std.notNull()).and(std.gt(0));
          if (minPeriods <= 1) {
            return {
              [hitCol]: hit,
              [annRetCol]: mean.mul(annualize),
              [cagrCol]: when([[cagrBase, logMean.mul(annualize).exp().sub(1)]], null),
              [annVolCol]: std.mul(sqrtAnn),
              [sharpeCol]: when([[sharpeBase, excess.div(std).mul(sqrtAnn)]], null),
            };
          }
          const hasMin = obs.ge(minPeriods);
          return {
            [hitCol]: when([[hasMin, hit]], null),
            [annRetCol]: when([[hasMin, mean.mul(annualize)]], null),
            [cagrCol]: when([[hasMin.and(cagrBase), logMean.mul(annualize).exp().sub(1)]], null),
            [annVolCol]: when([[hasMin, std.mul(sqrtAnn)]], null),
            [sharpeCol]: when([[hasMin.and(sharpeBase), excess.div(std).mul(sqrtAnn)]], null),
          };
        })
        .drop(sMean, sStd, sHit, sLogMean, sBadLog);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([obsCol, additiveRole()] as const),
          Object.freeze([hitCol, nonAdditiveRole("Regime hit rate cannot be summed or averaged across regimes.")] as const),
          Object.freeze([annRetCol, nonAdditiveRole("Annualized regime return cannot be summed or averaged across regimes.")] as const),
          Object.freeze([cagrCol, nonAdditiveRole("Regime CAGR cannot be summed or averaged across regimes.")] as const),
          Object.freeze([annVolCol, nonAdditiveRole("Annualized regime volatility cannot be summed or averaged across regimes.")] as const),
          Object.freeze([sharpeCol, nonAdditiveRole("Regime Sharpe ratio cannot be summed or averaged across regimes.")] as const),
        ]),
      }).typed<RegimeAttributionSchema<S, Regime, By, Prefix>>();
    }) as FrameFn<S, RegimeAttributionSchema<S, Regime, By, Prefix>>;
  },
);

// ---------------------------------------------------------------------------
// 3. Debt Cycles & Sovereign/Corporate Fundamentals (spec/financial-packs.md §4.3)
// ---------------------------------------------------------------------------

/**
 * Sovereign / sector debt-to-GDP snowball decomposition:
 * - `growthRateSpread = g - r`
 * - `snowball = ((r - g) / (1 + g)) * d` (`NULL` when `1 + g <= 0`)
 * - `stabilizingPrimaryBalance = snowball`
 * - `projectedDebtChange = snowball - primaryBalance` (default `primaryBalance = 0`).
 */
export const debtDynamics: (opts: DebtDynamicsOptions) => DebtDynamicsResult = /* @__PURE__ */ takes(
  "macro.debtDynamics",
  "1 debtToGdp nominalRate nominalGrowth primaryBalance",
  (opts: DebtDynamicsOptions): DebtDynamicsResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.debtDynamics() takes an options record.");
    const d = asFloatExpr(opts.debtToGdp, "debtToGdp");
    const r = asFloatExpr(opts.nominalRate, "nominalRate");
    const g = asFloatExpr(opts.nominalGrowth, "nominalGrowth");
    const pb =
      opts.primaryBalance !== undefined
        ? asFloatExpr(opts.primaryBalance, "primaryBalance")
        : (lit(0, t.Float64) as unknown as MacroFloatExpr);

    const denom = g.add(1) as unknown as MacroFloatExpr;
    const valid = denom.gt(0).and(d.notNull()).and(r.notNull()).and(g.notNull());
    const safeDenom = when([[denom.gt(0), denom]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const snowballInner = r.sub(g).div(safeDenom).mul(d) as unknown as MacroFloatExpr;

    const growthRateSpread = g.sub(r) as unknown as MacroFloatExpr;
    const snowball = when([[valid, snowballInner]], null) as unknown as MacroFloatExpr;
    const stabilizingPrimaryBalance = snowball;
    const projectedDebtChange = when([[valid.and(pb.notNull()), snowballInner.sub(pb)]], null) as unknown as MacroFloatExpr;

    return Object.freeze({
      growthRateSpread,
      snowball,
      stabilizingPrimaryBalance,
      projectedDebtChange,
    });
  },
);

/**
 * Amortizing BIS-style Debt Service Ratio:
 * `DSR = (i_p / (1 - (1 + i_p)^(-s))) * d_p` with smooth limit `(1 / s) * d_p` when `|i_p| < 1e-10`.
 * When `periodsPerYear > 1` (e.g. `4` for BIS quarterly DSR with annual `debtToIncome` and annual `rate`),
 * automatically scales `d_p = debtToIncome * periodsPerYear`, `i_p = rate / periodsPerYear`, and
 * (when `maturityYears` is supplied) `s = maturityYears * periodsPerYear`.
 * Returns `NULL` when maturity `<= 0`, `1 + i_p <= 0`, or `debtToIncome < 0`.
 */
export const debtServiceRatio: (opts: DebtServiceRatioOptions) => MacroFloatExpr = /* @__PURE__ */ takes(
  "macro.debtServiceRatio",
  "1 debtToIncome rate maturityPeriods maturityYears periodsPerYear",
  (opts: DebtServiceRatioOptions): MacroFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.debtServiceRatio() takes an options record.");
    const hasPeriods = opts.maturityPeriods !== undefined;
    const hasYears = opts.maturityYears !== undefined;
    if (hasPeriods === hasYears) {
      fail("E-TYPE", "macro.debtServiceRatio() requires exactly one of `maturityPeriods` or `maturityYears`.");
    }
    const periodsPerYear = opts.periodsPerYear ?? 1;
    if (typeof periodsPerYear !== "number" || !Number.isFinite(periodsPerYear) || periodsPerYear <= 0) {
      fail("E-TYPE", `macro.debtServiceRatio({ periodsPerYear }) must be a positive finite number, got ${String(periodsPerYear)}.`);
    }
    const rawDti = asFloatExpr(opts.debtToIncome, "debtToIncome");
    const rawRate = asFloatExpr(opts.rate, "rate");
    const dti = periodsPerYear === 1 ? rawDti : (rawDti.mul(periodsPerYear) as unknown as MacroFloatExpr);
    const i = periodsPerYear === 1 ? rawRate : (rawRate.div(periodsPerYear) as unknown as MacroFloatExpr);
    const s = hasYears
      ? (() => {
          const y = asFloatExpr(opts.maturityYears!, "maturityYears");
          return periodsPerYear === 1 ? y : (y.mul(periodsPerYear) as unknown as MacroFloatExpr);
        })()
      : asFloatExpr(opts.maturityPeriods!, "maturityPeriods");

    const onePlusI = i.add(1) as unknown as MacroFloatExpr;
    const valid = s.gt(0).and(onePlusI.gt(0)).and(rawDti.ge(0));
    const nearZero = i.abs().lt(1e-10);
    const safeS = when([[s.gt(0), s]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const safeBase = when([[onePlusI.gt(0), onePlusI]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const rawDenom = lit(1, t.Float64).sub(safeBase.pow(safeS.neg())) as unknown as MacroFloatExpr;
    const safeDenom = when([[nearZero, lit(1, t.Float64)]], rawDenom) as unknown as MacroFloatExpr;

    const zeroLimit = dti.div(safeS) as unknown as MacroFloatExpr;
    const general = i.div(safeDenom).mul(dti) as unknown as MacroFloatExpr;

    return when(
      [
        [valid.and(nearZero), zeroLimit],
        [valid, general],
      ],
      null,
    ) as unknown as MacroFloatExpr;
  },
);

/**
 * Aggregate a debt-schedule table by maturity `bucket` (and optional `by` keys such as `issuer`, `currency`):
 * computes `maturing_principal`, `share_of_total` (via grouped total join), `weighted_avg_coupon`, and
 * when `refiRate` is provided, `rate_reset_shock = maturing_principal * (refiRate - weighted_avg_coupon)`.
 */
export const maturityWall: {
  <
    F extends FrameLike,
    const Bucket extends keyof SchemaOfFrame<F> & string = keyof SchemaOfFrame<F> & string,
    const P extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const RefiRate extends number | (keyof SchemaOfFrame<F> & string) | undefined = undefined,
  >(
    frame: F,
    opts: MaturityWallOptions<SchemaOfFrame<F>, Bucket, P, never, RefiRate> & { readonly by: readonly [] },
  ): SameFrame<F, MaturityWallSchema<SchemaOfFrame<F>, Bucket, P, never, RefiRate>>;
  <
    F extends FrameLike,
    const Bucket extends keyof SchemaOfFrame<F> & string = keyof SchemaOfFrame<F> & string,
    const P extends NumericKey<SchemaOfFrame<F>> = NumericKey<SchemaOfFrame<F>>,
    const By extends keyof SchemaOfFrame<F> & string = never,
    const RefiRate extends number | (keyof SchemaOfFrame<F> & string) | undefined = undefined,
  >(
    frame: F,
    opts: MaturityWallOptions<SchemaOfFrame<F>, Bucket, P, By, RefiRate>,
  ): SameFrame<
    F,
    MaturityWallSchema<
      SchemaOfFrame<F>,
      Bucket,
      P,
      [By] extends [never] ? Exclude<keyof SchemaOfFrame<F> & EntityKeysOfFrame<F>, Bucket> : By,
      RefiRate
    >
  >;
  <
    S extends Schema = DynamicSchema,
    const Bucket extends keyof S & string = keyof S & string,
    const P extends NumericKey<S> = NumericKey<S>,
    const By extends keyof S & string = never,
    const RefiRate extends number | (keyof S & string) | undefined = undefined,
  >(
    opts: MaturityWallOptions<S, Bucket, P, By, RefiRate>,
  ): FrameFn<S, MaturityWallSchema<S, Bucket, P, By, RefiRate>>;
} = /* @__PURE__ */ dualFrame(
  "macro.maturityWall",
  "bucket principal coupon by refiRate",
  <
    S extends Schema = DynamicSchema,
    const Bucket extends keyof S & string = keyof S & string,
    const P extends NumericKey<S> = NumericKey<S>,
    const By extends keyof S & string = never,
    const RefiRate extends number | (keyof S & string) | undefined = undefined,
  >(
    opts: MaturityWallOptions<S, Bucket, P, By, RefiRate>,
  ): FrameFn<S, MaturityWallSchema<S, Bucket, P, By, RefiRate>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.maturityWall() takes an options record.");
    const bucketCol = ident(opts.bucket);
    const principalCol = ident(opts.principal);
    const couponCol = ident(opts.coupon);
    if (opts.by !== undefined) byListOf(opts.by);

    const hasRefi = opts.refiRate !== undefined;
    const refiConst = typeof opts.refiRate === "number" ? opts.refiRate : undefined;
    if (refiConst !== undefined && !Number.isFinite(refiConst)) {
      fail("E-TYPE", `macro.maturityWall({ refiRate }) must be a finite number or column name, got ${String(opts.refiRate)}.`);
    }
    const refiCol = typeof opts.refiRate === "string" ? ident(opts.refiRate) : undefined;
    if (hasRefi && refiConst === undefined && refiCol === undefined) {
      fail("E-TYPE", "macro.maturityWall({ refiRate }) must be a finite number or column name.");
    }

    const sPcSum = "__macro_mw_pc_sum";
    const sRefiPc = "__macro_mw_refi_pc";
    const sTotal = "__macro_mw_total";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "macro.maturityWall");
      requireCol(frame, bucketCol, { caller: "macro.maturityWall", label: "bucket" });
      requireCol(frame, principalCol, { numeric: true, caller: "macro.maturityWall", label: "principal" });
      requireCol(frame, couponCol, { numeric: true, caller: "macro.maturityWall", label: "coupon" });
      const byList = resolveByRole(frame, opts.by as string | readonly string[] | undefined, [bucketCol]);
      for (const c of byList) requireCol(frame, c, { caller: "macro.maturityWall", label: "by" });
      if (refiCol !== undefined) requireCol(frame, refiCol, { numeric: true, caller: "macro.maturityWall", label: "refiRate" });

      const u = frame.untyped();
      const groupKeys = [...byList, bucketCol];
      const bucketed = u.groupBy(groupKeys).agg((r) => {
        const p = r[principalCol]!;
        const pf = p.cast(t.Float64);
        const c = r[couponCol]!.cast(t.Float64);
        return {
          maturing_principal: p.sum(),
          [sPcSum]: pf.mul(c).sum(),
          ...(refiCol !== undefined ? { [sRefiPc]: pf.mul(r[refiCol]!.cast(t.Float64)).sum() } : {}),
        };
      });

      const withTotals = bucketed.assign((r) => ({
        [sTotal]:
          byList.length > 0
            ? r["maturing_principal"]!.cast(t.Float64).sum().over({ by: byList })
            : r["maturing_principal"]!.cast(t.Float64).sum().over(),
      }));

      const withMetrics = hasRefi
        ? withTotals.assign((r) => {
            const mp = r["maturing_principal"]!.cast(t.Float64);
            const tot = r[sTotal]!.cast(t.Float64);
            const pc = r[sPcSum]!.cast(t.Float64);
            const wac = when([[mp.gt(0), pc.div(mp)]], null);
            const share = when([[tot.gt(0), mp.div(tot)]], null);
            const refi =
              refiConst !== undefined
                ? (lit(refiConst, t.Float64) as unknown as MacroFloatExpr)
                : (when([[mp.gt(0), r[sRefiPc]!.cast(t.Float64).div(mp)]], null) as unknown as MacroFloatExpr);
            const shock = when([[mp.gt(0).and(wac.notNull()).and(refi.notNull()), mp.mul(refi.sub(wac))]], null);
            return {
              share_of_total: share,
              weighted_avg_coupon: wac,
              rate_reset_shock: shock,
            };
          })
        : withTotals.assign((r) => {
            const mp = r["maturing_principal"]!.cast(t.Float64);
            const tot = r[sTotal]!.cast(t.Float64);
            const pc = r[sPcSum]!.cast(t.Float64);
            return {
              share_of_total: when([[tot.gt(0), mp.div(tot)]], null),
              weighted_avg_coupon: when([[mp.gt(0), pc.div(mp)]], null),
            };
          });

      const out =
        refiCol !== undefined
          ? withMetrics.drop(sPcSum, sTotal, sRefiPc)
          : withMetrics.drop(sPcSum, sTotal);

      const wallMeasures: (readonly [string, Measure])[] = [
        Object.freeze(["maturing_principal", additiveRole()] as const),
        Object.freeze(["share_of_total", nonAdditiveRole("Maturity bucket share of total cannot be summed or averaged across groups.")] as const),
        Object.freeze(["weighted_avg_coupon", nonAdditiveRole("Weighted average coupon cannot be summed or averaged across buckets without principal weighting.")] as const),
      ];
      if (hasRefi) {
        wallMeasures.push(Object.freeze(["rate_reset_shock", additiveRole()] as const));
      }

      return withOptionalRoles(out, {
        measures: Object.freeze(wallMeasures),
      }).typed<MaturityWallSchema<S, Bucket, P, By, RefiRate>>();
    }) as FrameFn<S, MaturityWallSchema<S, Bucket, P, By, RefiRate>>;
  },
);

/**
 * Corporate / sovereign credit fundamental ratios with safe zero/negative-denominator `NULL` guards:
 * - `interestCoverage = ebitda / interestExpense` (`NULL` when `interestExpense <= 0`)
 * - `grossLeverage = totalDebt / ebitda` (`NULL` when `ebitda <= 0`)
 * - `netLeverage = (totalDebt - cash) / ebitda` (`NULL` when `ebitda <= 0`)
 * - `fixedChargeCoverage = ebitda / fixedCharges` (defaults to `interestExpense`; `NULL` when `<= 0`)
 * - `debtToCapital = totalDebt / (totalDebt + equity)` (`NULL` when `equity` omitted or `totalDebt + equity <= 0`).
 */
export const creditFundamentals: (opts: CreditFundamentalsOptions) => CreditFundamentalsResult = /* @__PURE__ */ takes(
  "macro.creditFundamentals",
  "1 ebitda interestExpense totalDebt cash fixedCharges equity",
  (opts: CreditFundamentalsOptions): CreditFundamentalsResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.creditFundamentals() takes an options record.");
    const ebitda = asFloatExpr(opts.ebitda, "ebitda");
    const interest = asFloatExpr(opts.interestExpense, "interestExpense");
    const debt = asFloatExpr(opts.totalDebt, "totalDebt");
    const cash =
      opts.cash !== undefined ? asFloatExpr(opts.cash, "cash") : (lit(0, t.Float64) as unknown as MacroFloatExpr);
    const fixed =
      opts.fixedCharges !== undefined ? asFloatExpr(opts.fixedCharges, "fixedCharges") : interest;

    const interestCoverage = when([[interest.gt(0).and(ebitda.notNull()), ebitda.div(interest)]], null) as unknown as MacroFloatExpr;
    const grossLeverage = when([[ebitda.gt(0).and(debt.notNull()), debt.div(ebitda)]], null) as unknown as MacroFloatExpr;
    const netLeverage = when([[ebitda.gt(0).and(debt.notNull()).and(cash.notNull()), debt.sub(cash).div(ebitda)]], null) as unknown as MacroFloatExpr;
    const fixedChargeCoverage = when([[fixed.gt(0).and(ebitda.notNull()), ebitda.div(fixed)]], null) as unknown as MacroFloatExpr;

    let debtToCapital: MacroFloatExpr;
    if (opts.equity !== undefined) {
      const equity = asFloatExpr(opts.equity, "equity");
      const capital = debt.add(equity) as unknown as MacroFloatExpr;
      debtToCapital = when([[capital.gt(0).and(debt.notNull()).and(equity.notNull()), debt.div(capital)]], null) as unknown as MacroFloatExpr;
    } else {
      debtToCapital = nullFloat();
    }

    return Object.freeze({
      interestCoverage,
      grossLeverage,
      netLeverage,
      fixedChargeCoverage,
      debtToCapital,
    });
  },
);

// ---------------------------------------------------------------------------
// 4. Rates, Inflation Decomposition, Policy Pricing & FX (spec/financial-packs.md §4.4)
// ---------------------------------------------------------------------------

/**
 * Fisher real interest rate:
 * - `exact: true` (default, textbook Fisher identity): `(1 + nominal) / (1 + inflation) - 1` (`NULL` when `1 + inflation <= 0`)
 * - `exact: false`: `nominal - inflation`.
 * (Contrast `breakevenInflation`, which defaults `exact: false` per street TIPS/Treasury breakeven convention.)
 */
export const fisherRealRate: (opts: FisherRealRateOptions) => MacroFloatExpr = /* @__PURE__ */ takes(
  "macro.fisherRealRate",
  "1 nominal inflation exact",
  (opts: FisherRealRateOptions): MacroFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.fisherRealRate() takes an options record.");
    const nominal = asFloatExpr(opts.nominal, "nominal");
    const inflation = asFloatExpr(opts.inflation, "inflation");
    const exact = opts.exact ?? true;
    if (typeof exact !== "boolean") fail("E-TYPE", `macro.fisherRealRate({ exact }) must be a boolean, got ${String(exact)}.`);
    if (!exact) return nominal.sub(inflation) as unknown as MacroFloatExpr;
    const denom = inflation.add(1) as unknown as MacroFloatExpr;
    const safeDenom = when([[denom.gt(0), denom]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    return when([[denom.gt(0).and(nominal.notNull()), nominal.add(1).div(safeDenom).sub(1)]], null) as unknown as MacroFloatExpr;
  },
);

/**
 * Market-implied breakeven inflation from nominal Treasury and real TIPS yields:
 * - `exact: false` (default, universal TIPS/Treasury market convention): `nominalYield - realYield`
 * - `exact: true`: `(1 + nominalYield) / (1 + realYield) - 1` (`NULL` when `1 + realYield <= 0`).
 * (Contrast `fisherRealRate`, which defaults `exact: true`.)
 */
export const breakevenInflation: (opts: BreakevenInflationOptions) => MacroFloatExpr = /* @__PURE__ */ takes(
  "macro.breakevenInflation",
  "1 nominalYield realYield exact",
  (opts: BreakevenInflationOptions): MacroFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.breakevenInflation() takes an options record.");
    const nom = asFloatExpr(opts.nominalYield, "nominalYield");
    const real = asFloatExpr(opts.realYield, "realYield");
    const exact = opts.exact ?? false;
    if (typeof exact !== "boolean") fail("E-TYPE", `macro.breakevenInflation({ exact }) must be a boolean, got ${String(exact)}.`);
    if (!exact) return nom.sub(real) as unknown as MacroFloatExpr;
    const denom = real.add(1) as unknown as MacroFloatExpr;
    const safeDenom = when([[denom.gt(0), denom]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    return when([[denom.gt(0).and(nom.notNull()), nom.add(1).div(safeDenom).sub(1)]], null) as unknown as MacroFloatExpr;
  },
);

/**
 * Implied forward inflation / rate between tenors `nearTime < farTime` (e.g. 5y5y from 5y and 10y breakevens):
 * - `"linear"` (default) or `"continuous"` (alias): `(farTime * farRate - nearTime * nearRate) / (farTime - nearTime)`
 * - `"compound"` or `"annual"` (alias): `((1 + farRate)^farTime / (1 + nearRate)^nearTime)^(1 / (farTime - nearTime)) - 1`
 * Returns `NULL` when `farTime <= nearTime`, `nearTime < 0`, or (under `"compound"`/`"annual"`) `1 + rate <= 0`.
 */
export const forwardInflation: (opts: ForwardInflationOptions) => MacroFloatExpr = /* @__PURE__ */ takes(
  "macro.forwardInflation",
  "1 nearRate nearTime farRate farTime compounding",
  (opts: ForwardInflationOptions): MacroFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.forwardInflation() takes an options record.");
    const r1 = asFloatExpr(opts.nearRate, "nearRate");
    const t1 = asFloatExpr(opts.nearTime, "nearTime");
    const r2 = asFloatExpr(opts.farRate, "farRate");
    const t2 = asFloatExpr(opts.farTime, "farTime");
    const compounding = opts.compounding ?? "linear";
    if (
      compounding !== "linear" &&
      compounding !== "continuous" &&
      compounding !== "compound" &&
      compounding !== "annual"
    ) {
      fail(
        "E-TYPE",
        `macro.forwardInflation({ compounding }) must be "linear", "continuous", "compound", or "annual", got ${JSON.stringify(compounding)}.`,
      );
    }
    const dt = t2.sub(t1) as unknown as MacroFloatExpr;
    const safeDt = when([[dt.gt(0), dt]], lit(1, t.Float64)) as unknown as MacroFloatExpr;

    if (compounding === "linear" || compounding === "continuous") {
      const valid = dt.gt(0).and(t1.ge(0)).and(r1.notNull()).and(r2.notNull());
      return when([[valid, r2.mul(t2).sub(r1.mul(t1)).div(safeDt)]], null) as unknown as MacroFloatExpr;
    }

    const b1 = r1.add(1) as unknown as MacroFloatExpr;
    const b2 = r2.add(1) as unknown as MacroFloatExpr;
    const valid = dt.gt(0).and(t1.ge(0)).and(b1.gt(0)).and(b2.gt(0));
    const safeB1 = when([[b1.gt(0), b1]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const safeB2 = when([[b2.gt(0), b2]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const ratio = safeB2.pow(t2).div(safeB1.pow(t1)) as unknown as MacroFloatExpr;
    const fwd = ratio.pow(lit(1, t.Float64).div(safeDt)).sub(1) as unknown as MacroFloatExpr;
    return when([[valid, fwd]], null) as unknown as MacroFloatExpr;
  },
);

/**
 * CME FedWatch-style single-meeting rate-move extraction from 30-day Fed Funds futures price `futuresPrice`
 * (on 100-minus-rate scale, e.g. `95.50` -> `0.045`):
 * - `impliedAvgRate = (100 - futuresPrice) / 100`
 * - `postMeetingRate = (daysInMonth * impliedAvgRate - meetingDay * preMeetingRate) / (daysInMonth - meetingDay)`
 * - `expectedMoveBps = (postMeetingRate - preMeetingRate) * 10000`
 * - `expectedSteps = (postMeetingRate - preMeetingRate) / step` (unclamped signed step count, preserving multi-step moves e.g. `+1.5` for +37.5 bps)
 * - `impliedHikeProb = clamp(expectedSteps, 0, 1)` (single-step clamped probability)
 * - `impliedCutProb = clamp(-expectedSteps, 0, 1)` (single-step clamped probability)
 * Returns `NULL` when `meetingDay < 0 || meetingDay >= daysInMonth || daysInMonth <= 0` (and `NULL` steps/probabilities if `step <= 0`).
 */
export const fedFundsImpliedMove: (opts: FedFundsImpliedMoveOptions) => FedFundsImpliedMoveResult = /* @__PURE__ */ takes(
  "macro.fedFundsImpliedMove",
  "1 futuresPrice preMeetingRate meetingDay daysInMonth step",
  (opts: FedFundsImpliedMoveOptions): FedFundsImpliedMoveResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.fedFundsImpliedMove() takes an options record.");
    const P = asFloatExpr(opts.futuresPrice, "futuresPrice").nanToNull() as unknown as MacroFloatExpr;
    const rPre = asFloatExpr(opts.preMeetingRate, "preMeetingRate").nanToNull() as unknown as MacroFloatExpr;
    const d = asFloatExpr(opts.meetingDay, "meetingDay").nanToNull() as unknown as MacroFloatExpr;
    const N = asFloatExpr(opts.daysInMonth, "daysInMonth").nanToNull() as unknown as MacroFloatExpr;
    const step =
      opts.step !== undefined
        ? (asFloatExpr(opts.step, "step").nanToNull() as unknown as MacroFloatExpr)
        : (lit(0.0025, t.Float64) as unknown as MacroFloatExpr);

    const remDays = N.sub(d) as unknown as MacroFloatExpr;
    const valid = d.ge(0).and(d.lt(N)).and(N.gt(0)).and(P.notNull()).and(rPre.notNull());
    const validProb = valid.and(step.gt(0));
    const safeRem = when([[remDays.gt(0), remDays]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const safeStep = when([[step.gt(0), step]], lit(1, t.Float64)) as unknown as MacroFloatExpr;

    const avgInner = lit(100, t.Float64).sub(P).div(100) as unknown as MacroFloatExpr;
    const postInner = N.mul(avgInner).sub(d.mul(rPre)).div(safeRem) as unknown as MacroFloatExpr;
    const moveInner = postInner.sub(rPre) as unknown as MacroFloatExpr;
    const bpsInner = moveInner.mul(10_000) as unknown as MacroFloatExpr;
    const stepsInner = moveInner.div(safeStep) as unknown as MacroFloatExpr;
    const hikeInner = clamp01(stepsInner);
    const cutInner = clamp01(stepsInner.neg() as unknown as MacroFloatExpr);

    return Object.freeze({
      impliedAvgRate: when([[valid, avgInner]], null) as unknown as MacroFloatExpr,
      postMeetingRate: when([[valid, postInner]], null) as unknown as MacroFloatExpr,
      expectedMoveBps: when([[valid, bpsInner]], null) as unknown as MacroFloatExpr,
      expectedSteps: when([[validProb, stepsInner]], null) as unknown as MacroFloatExpr,
      impliedHikeProb: when([[validProb, hikeInner]], null) as unknown as MacroFloatExpr,
      impliedCutProb: when([[validProb, cutInner]], null) as unknown as MacroFloatExpr,
    });
  },
);

/**
 * Real exchange rate `realFx = nominalFx * (foreignPrice / domesticPrice)` and optional PPP valuation gap
 * `pppDeviation = realFx / pppBaseline - 1` when `pppBaseline` is supplied.
 */
export const realExchangeRate: (opts: RealExchangeRateOptions) => RealExchangeRateResult = /* @__PURE__ */ takes(
  "macro.realExchangeRate",
  "1 nominalFx foreignPrice domesticPrice pppBaseline",
  (opts: RealExchangeRateOptions): RealExchangeRateResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.realExchangeRate() takes an options record.");
    const nom = asFloatExpr(opts.nominalFx, "nominalFx");
    const pf = asFloatExpr(opts.foreignPrice, "foreignPrice");
    const pd = asFloatExpr(opts.domesticPrice, "domesticPrice");

    const valid = nom.gt(0).and(pf.gt(0)).and(pd.gt(0));
    const safePd = when([[pd.gt(0), pd]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const realInner = nom.mul(pf.div(safePd)) as unknown as MacroFloatExpr;
    const realFx = when([[valid, realInner]], null) as unknown as MacroFloatExpr;

    if (opts.pppBaseline === undefined) {
      return Object.freeze({ realFx });
    }
    const base = asFloatExpr(opts.pppBaseline, "pppBaseline");
    const safeBase = when([[base.gt(0), base]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const pppDeviation = when([[valid.and(base.gt(0)), realInner.div(safeBase).sub(1)]], null) as unknown as MacroFloatExpr;
    return Object.freeze({ realFx, pppDeviation });
  },
);

/**
 * FX carry metrics under CIP (`F = S * (1 + r_dom * T) / (1 + r_for * T)` where `S = domestic / foreign = quote / base`):
 * - `quoteConvention: "domestic_per_foreign"` (default): carry of holding domestic currency funded in foreign:
 *   `rateDiffCarry = domesticRate - foreignRate`, `forwardImpliedCarry = (forward / spot - 1) / time`.
 * - `quoteConvention: "pair_base_quote"`: long-pair carry (long base/foreign currency funded in quote/domestic currency, e.g. long `EURUSD`):
 *   `rateDiffCarry = foreignRate - domesticRate`, `forwardImpliedCarry = (spot / forward - 1) / time`.
 * `forwardImpliedCarry` is emitted when both `spot` and `forward` are supplied (`time` defaults to `1`).
 */
export const fxCarry: (opts: FxCarryOptions) => FxCarryResult = /* @__PURE__ */ takes(
  "macro.fxCarry",
  "1 domesticRate foreignRate spot forward time quoteConvention",
  (opts: FxCarryOptions): FxCarryResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.fxCarry() takes an options record.");
    const quoteConvention = opts.quoteConvention ?? "domestic_per_foreign";
    if (quoteConvention !== "domestic_per_foreign" && quoteConvention !== "pair_base_quote") {
      fail(
        "E-TYPE",
        `macro.fxCarry({ quoteConvention }) must be "domestic_per_foreign" or "pair_base_quote", got ${JSON.stringify(quoteConvention)}.`,
      );
    }
    const dom = asFloatExpr(opts.domesticRate, "domesticRate");
    const forR = asFloatExpr(opts.foreignRate, "foreignRate");
    const rateDiffCarry = (quoteConvention === "pair_base_quote" ? forR.sub(dom) : dom.sub(forR)) as unknown as MacroFloatExpr;

    const hasSpot = opts.spot !== undefined;
    const hasFwd = opts.forward !== undefined;
    if (hasSpot !== hasFwd) {
      fail("E-TYPE", "macro.fxCarry() requires both spot and forward when computing forwardImpliedCarry.");
    }
    if (!hasSpot) {
      return Object.freeze({ rateDiffCarry });
    }
    const spot = asFloatExpr(opts.spot!, "spot");
    const fwd = asFloatExpr(opts.forward!, "forward");
    const T =
      opts.time !== undefined ? asFloatExpr(opts.time, "time") : (lit(1, t.Float64) as unknown as MacroFloatExpr);

    const valid = spot.gt(0).and(fwd.gt(0)).and(T.gt(0));
    const safeSpot = when([[spot.gt(0), spot]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const safeFwd = when([[fwd.gt(0), fwd]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const safeT = when([[T.gt(0), T]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const fwdRatio =
      quoteConvention === "pair_base_quote"
        ? (spot.div(safeFwd).sub(1).div(safeT) as unknown as MacroFloatExpr)
        : (fwd.div(safeSpot).sub(1).div(safeT) as unknown as MacroFloatExpr);
    const forwardImpliedCarry = when([[valid, fwdRatio]], null) as unknown as MacroFloatExpr;
    return Object.freeze({ rateDiffCarry, forwardImpliedCarry });
  },
);

const CONVERT_CURRENCY_KEYS = [
  "value",
  "baseCurrency",
  "currency",
  "fxCurrency",
  "on",
  "asOf",
  "time",
  "spot",
  "forward",
  "carryRate",
  "localReturn",
  "by",
  "direction",
  "tolerance",
  "allowExact",
  "tieBreak",
  "as",
  "fxCol",
  "prefix",
] as const;

interface ParsedConvertCurrencyOptions {
  readonly valueCol: string;
  readonly baseCurrency: string;
  readonly currencyCol: string;
  readonly fxCurrencyCol: string;
  readonly explicitAsOf: string | undefined;
  readonly spotCol: string;
  readonly forwardCol: string | undefined;
  readonly carryCol: string | undefined;
  readonly localRetCol: string | undefined;
  readonly byList: readonly string[];
  readonly allowExact: boolean;
  readonly tieBreak: "unique" | string | readonly string[];
  readonly prefix: string;
  readonly outCol: string;
  readonly fxOutCol: string;
}

function parseConvertCurrencyOptions(opts: ConvertCurrencyOptions): ParsedConvertCurrencyOptions {
  if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.convertCurrency() takes an options record.");
  const valueCol = ident(opts.value);
  if (typeof opts.baseCurrency !== "string" || opts.baseCurrency.trim().length === 0) {
    fail("E-TYPE", "macro.convertCurrency({ baseCurrency }) must be a non-empty currency code string.");
  }
  const baseCurrency = opts.baseCurrency.trim();
  const currencyCol = ident(opts.currency ?? "currency");
  const fxCurrencyCol = ident(opts.fxCurrency ?? currencyCol);
  const explicitAsOf = resolveTimeAlias(opts.on, opts.asOf, "macro.convertCurrency", "asOf");
  if (opts.time !== undefined) ident(opts.time);
  const spotCol = ident(opts.spot ?? "spot");
  const forwardCol = opts.forward !== undefined ? ident(opts.forward) : undefined;
  const carryCol = opts.carryRate !== undefined ? ident(opts.carryRate) : undefined;
  if (forwardCol !== undefined && carryCol !== undefined) {
    fail("E-TYPE", "macro.convertCurrency() accepts at most one of `carryRate` or `forward`.");
  }
  const localRetCol = opts.localReturn !== undefined ? ident(opts.localReturn) : undefined;
  const byList = byListOf(opts.by);
  const direction = opts.direction ?? "backward";
  if (direction !== "backward") {
    fail("E-TYPE", `macro.convertCurrency({ direction }) must be "backward", got ${JSON.stringify(direction)}.`);
  }
  const allowExact = opts.allowExact ?? true;
  if (typeof allowExact !== "boolean") {
    fail("E-TYPE", `macro.convertCurrency({ allowExact }) must be a boolean, got ${String(allowExact)}.`);
  }
  const tieBreak =
    opts.tieBreak !== undefined
      ? opts.tieBreak === "unique"
        ? "unique"
        : Array.isArray(opts.tieBreak)
          ? opts.tieBreak.map(ident)
          : ident(opts.tieBreak as string)
      : "unique";
  const prefix = requirePrefix(opts.prefix, "macro.convertCurrency");
  const outCol = ident(opts.as ?? `${prefix}${valueCol}_${baseCurrency.toLowerCase()}`);
  const fxOutCol = ident(opts.fxCol ?? `${prefix}fx_rate`);
  return {
    valueCol,
    baseCurrency,
    currencyCol,
    fxCurrencyCol,
    explicitAsOf,
    spotCol,
    forwardCol,
    carryCol,
    localRetCol,
    byList,
    allowExact,
    tieBreak,
    prefix,
    outCol,
    fxOutCol,
  };
}

function buildConvertCurrency<
  L extends FrameLike,
  R extends MatchingFrame<L>,
  const Val extends string = string,
  const BaseCcy extends string = string,
  const As extends string | undefined = undefined,
  const FxCol extends string | undefined = undefined,
  const Prefix extends string = "",
  const LocalReturn extends string | undefined = undefined,
  const CarryCol extends string | undefined = undefined,
  const FwdCol extends string | undefined = undefined,
>(
  base: L,
  fxRates: R,
  opts: ConvertCurrencyOptions<Val, BaseCcy, As, FxCol, Prefix, LocalReturn, CarryCol, FwdCol>,
): SameFrame<
  L,
  ConvertCurrencySchema<
    SchemaOfFrame<L>,
    ConvertCurrencyOutCol<Val, BaseCcy, As, Prefix>,
    ConvertCurrencyFxCol<FxCol, Prefix>,
    Prefix,
    LocalReturn,
    [CarryCol] extends [string] ? true : [FwdCol] extends [string] ? true : false
  >
> {
  const baseFrame = requireFrame(base, "macro.convertCurrency", "base");
  const fxFrame = requireFrame(fxRates, "macro.convertCurrency", "fxRates");
  const {
    valueCol,
    baseCurrency,
    currencyCol,
    fxCurrencyCol,
    explicitAsOf,
    spotCol,
    forwardCol,
    carryCol,
    localRetCol,
    byList,
    allowExact,
    tieBreak,
    prefix,
    outCol,
    fxOutCol,
  } = parseConvertCurrencyOptions(opts);
  const asOfCol = resolveTimeCol(baseFrame, explicitAsOf, "date");
  const fxTimeCol = resolveTimeCol(fxFrame, opts.time, explicitAsOf ?? "date");

    requireCol(baseFrame, valueCol, { numeric: true, caller: "macro.convertCurrency", label: "value" });
    requireCol(baseFrame, currencyCol, { caller: "macro.convertCurrency", label: "currency" });
    requireCol(baseFrame, asOfCol, { caller: "macro.convertCurrency", label: "asOf" });
    if (localRetCol !== undefined) {
      requireCol(baseFrame, localRetCol, { numeric: true, caller: "macro.convertCurrency", label: "localReturn" });
    }
    for (const c of byList) requireCol(baseFrame, c, { caller: "macro.convertCurrency", label: "by" });

    requireCol(fxFrame, fxCurrencyCol, { caller: "macro.convertCurrency", label: opts.fxCurrency ? "fxCurrency" : "currency" });
    requireCol(fxFrame, fxTimeCol, { caller: "macro.convertCurrency", label: "time" });
    requireCol(fxFrame, spotCol, { numeric: true, caller: "macro.convertCurrency", label: "spot" });
    if (carryCol !== undefined) {
      requireCol(fxFrame, carryCol, { numeric: true, caller: "macro.convertCurrency", label: "carryRate" });
    }
    if (forwardCol !== undefined) {
      requireCol(fxFrame, forwardCol, { numeric: true, caller: "macro.convertCurrency", label: "forward" });
    }
    const tbCols: readonly string[] = tieBreak === "unique" ? [] : Array.isArray(tieBreak) ? tieBreak : [tieBreak];
    for (const c of tbCols) requireCol(fxFrame, c, { caller: "macro.convertCurrency", label: "tieBreak" });

    // Preserve input measure semantics (`snapshot` vs `additive`) while transitioning currencyColumn -> fixed baseCurrency.
    const baseRolesInfo = safeRoles(baseFrame);
    const valMeasure = (baseRolesInfo?.roles.measures ?? []).find(([c]) => c === valueCol)?.[1];
    const transitionedMeasure: Measure =
      valMeasure?.kind === "snapshot"
        ? Object.freeze({
            kind: "snapshot" as const,
            entityKey: valMeasure.entityKey,
            ...(valMeasure.unit !== undefined ? { unit: valMeasure.unit } : {}),
            currency: baseCurrency,
          })
        : Object.freeze({
            kind: "additive" as const,
            ...(valMeasure && valMeasure.kind !== "none" && valMeasure.kind !== "ratio" && valMeasure.unit !== undefined
              ? { unit: valMeasure.unit }
              : {}),
            currency: baseCurrency,
          });

    let leftFrame = baseFrame.untyped();
    if (baseRolesInfo !== undefined) {
      const leftHasAnnotatedTime =
        (baseRolesInfo.roles.eventTime !== undefined && !baseRolesInfo.inferred.includes("eventTime")) ||
        (baseRolesInfo.roles.knownAt !== undefined && !baseRolesInfo.inferred.includes("knownAt"));
      if (!leftHasAnnotatedTime || baseRolesInfo.roles.eventTime === asOfCol) {
        leftFrame = withOptionalRoles(leftFrame, { eventTime: asOfCol });
      }
    }

    const sFxTime = "__macro_fx_time";
    const sFxSpot = "__macro_fx_spot";
    const sFxCarry = "__macro_fx_carry";
    const sFxRet = "__macro_fx_ret";
    const sFxPrev = "__macro_fx_prev";
    const tbScratch = tbCols.map((_, idx) => `__macro_fx_tb_${idx}`);
    const hasCarry = carryCol !== undefined || forwardCol !== undefined;
    const needFxRetOnRight = localRetCol !== undefined && byList.length === 0;

    let rightFrame = fxFrame.untyped();
    const fxRolesInfo = safeRoles(rightFrame);
    const fxHasKnownAt =
      fxRolesInfo !== undefined &&
      fxRolesInfo.roles.knownAt !== undefined &&
      !fxRolesInfo.inferred.includes("knownAt");

    if (needFxRetOnRight) {
      const fxOrderCols = tbCols.length > 0 ? [fxTimeCol, ...tbCols] : resolveOrderSpec(fxFrame, fxTimeCol);
      const fxOrderSpec = fxOrderCols.map((c) => asc(c));
      const uniqueKeys = [...new Set([fxCurrencyCol, ...fxOrderCols])];
      rightFrame = rightFrame
        .expect(law.unique(...(uniqueKeys as [string, ...string[]])), { assume: true })
        .assign((r) => ({
          [sFxPrev]: r[spotCol]!.cast(t.Float64).nanToNull().shift(1, { by: [fxCurrencyCol], orderBy: fxOrderSpec } as never),
        }))
        .assign((r) => {
          const cur = r[spotCol]!.cast(t.Float64).nanToNull();
          const prev = r[sFxPrev]!.cast(t.Float64);
          return {
            [sFxRet]: when([[cur.notNull().and(cur.gt(0)).and(prev.notNull()).and(prev.gt(0)), cur.div(prev).sub(1)]], null),
          };
        });
    }

    const rightAssignCols: string[] = [currencyCol, sFxTime, sFxSpot];
    if (hasCarry) rightAssignCols.push(sFxCarry);
    if (needFxRetOnRight) rightAssignCols.push(sFxRet);
    rightAssignCols.push(...tbScratch);

    rightFrame = rightFrame
      .assign((r) => {
        const spotExpr = r[spotCol]!.cast(t.Float64).nanToNull();
        const extra: Record<string, C.RowValue> = {
          ...(fxCurrencyCol !== currencyCol ? { [currencyCol]: r[fxCurrencyCol]! } : {}),
          [sFxTime]: r[fxTimeCol]!,
          [sFxSpot]: spotExpr,
        };
        if (carryCol !== undefined) {
          extra[sFxCarry] = r[carryCol]!.cast(t.Float64).nanToNull();
        } else if (forwardCol !== undefined) {
          const fwdExpr = r[forwardCol]!.cast(t.Float64).nanToNull();
          const ok = spotExpr.notNull().and(spotExpr.gt(0)).and(fwdExpr.notNull()).and(fwdExpr.gt(0));
          const safeSpot = when([[spotExpr.gt(0), spotExpr]], lit(1, t.Float64));
          extra[sFxCarry] = when([[ok, fwdExpr.div(safeSpot).sub(1)]], null);
        }
        for (let i = 0; i < tbCols.length; i++) {
          extra[tbScratch[i]!] = r[tbCols[i]!]!;
        }
        return extra;
      })
      .select(...rightAssignCols);

    rightFrame = withOptionalRoles(rightFrame, {
      eventTime: sFxTime,
      entityKeys: Object.freeze([currencyCol]),
      ...(tieBreak === "unique" ? { uniqueOrder: true as const } : {}),
      ...(fxHasKnownAt ? { knownAt: Object.freeze({ column: sFxTime }) } : {}),
    });

    const mappedTieBreak =
      tieBreak === "unique" ? "unique" : tbScratch.length === 1 ? tbScratch[0]! : tbScratch;

    let joined = leftFrame.asofJoin(rightFrame, {
      on: [currencyCol],
      time: [asOfCol, sFxTime],
      direction: "backward",
      how: "left",
      allowExact,
      tieBreak: mappedTieBreak,
      ...(opts.tolerance !== undefined ? { tolerance: opts.tolerance } : {}),
    });

    joined = joined.assign((r) => {
      const isBase = r[currencyCol]!.cast(t.String).eq(lit(baseCurrency, t.String));
      const spotRaw = r[sFxSpot]!.cast(t.Float64).nanToNull();
      const fxRate = when(
        [
          [isBase, lit(1, t.Float64)],
          [spotRaw.notNull().and(spotRaw.gt(0)), spotRaw],
        ],
        null,
      );
      const val = r[valueCol]!.cast(t.Float64).nanToNull();
      return {
        [fxOutCol]: fxRate,
        [outCol]: when([[val.notNull().and(fxRate.notNull()), val.mul(fxRate)]], null),
      };
    });

    const dropCols: string[] = [sFxTime, sFxSpot, ...tbScratch];
    if (hasCarry) dropCols.push(sFxCarry);
    if (needFxRetOnRight) dropCols.push(sFxRet);

    if (localRetCol !== undefined) {
      const locOut = ident(`${prefix}local_return`);
      const fxRetOut = ident(`${prefix}fx_return`);
      const unhedgedOut = ident(`${prefix}unhedged_return`);
      const hedgedOut = ident(`${prefix}hedged_return`);

      if (byList.length > 0) {
        const sBaseFxPrev = "__macro_fx_base_prev";
        joined = joined
          .assign((r) => ({
            [sBaseFxPrev]: r[fxOutCol]!.cast(t.Float64).shift(1, { by: byList, orderBy: resolveOrderSpec(joined, asOfCol).map((c) => asc(c)) } as never),
          }))
          .assign((r) => {
            const isBase = r[currencyCol]!.cast(t.String).eq(lit(baseCurrency, t.String));
            const curFx = r[fxOutCol]!.cast(t.Float64);
            const prevFx = r[sBaseFxPrev]!.cast(t.Float64);
            const loc = r[localRetCol]!.cast(t.Float64).nanToNull();
            const fxRet = when(
              [
                [isBase, lit(0, t.Float64)],
                [curFx.notNull().and(curFx.gt(0)).and(prevFx.notNull()).and(prevFx.gt(0)), curFx.div(prevFx).sub(1)],
              ],
              null,
            );
            const unhedged = when([[loc.notNull().and(fxRet.notNull()), loc.add(1).mul(fxRet.add(1)).sub(1)]], null);
            if (!hasCarry) {
              return { [locOut]: loc, [fxRetOut]: fxRet, [unhedgedOut]: unhedged };
            }
            const carry = when([[isBase, lit(0, t.Float64)]], r[sFxCarry]!.cast(t.Float64));
            const hedged = when([[loc.notNull().and(carry.notNull()), loc.add(carry)]], null);
            return { [locOut]: loc, [fxRetOut]: fxRet, [unhedgedOut]: unhedged, [hedgedOut]: hedged };
          });
        dropCols.push(sBaseFxPrev);
      } else {
        joined = joined.assign((r) => {
          const isBase = r[currencyCol]!.cast(t.String).eq(lit(baseCurrency, t.String));
          const loc = r[localRetCol]!.cast(t.Float64).nanToNull();
          const fxRet = when([[isBase, lit(0, t.Float64)]], r[sFxRet]!.cast(t.Float64));
          const unhedged = when([[loc.notNull().and(fxRet.notNull()), loc.add(1).mul(fxRet.add(1)).sub(1)]], null);
          if (!hasCarry) {
            return { [locOut]: loc, [fxRetOut]: fxRet, [unhedgedOut]: unhedged };
          }
          const carry = when([[isBase, lit(0, t.Float64)]], r[sFxCarry]!.cast(t.Float64));
          const hedged = when([[loc.notNull().and(carry.notNull()), loc.add(carry)]], null);
          return { [locOut]: loc, [fxRetOut]: fxRet, [unhedgedOut]: unhedged, [hedgedOut]: hedged };
        });
      }
    }

    const returnMeasures =
      localRetCol !== undefined
        ? [
            Object.freeze([ident(`${prefix}local_return`), nonAdditiveRole("Local currency period return cannot be summed or averaged without compounding.")] as const),
            Object.freeze([ident(`${prefix}fx_return`), nonAdditiveRole("FX period return cannot be summed or averaged without compounding.")] as const),
            Object.freeze([ident(`${prefix}unhedged_return`), nonAdditiveRole("Unhedged base-currency return cannot be summed or averaged without compounding.")] as const),
            ...(hasCarry
              ? [Object.freeze([ident(`${prefix}hedged_return`), nonAdditiveRole("Hedged base-currency return cannot be summed or averaged without compounding.")] as const)]
              : []),
          ]
        : [];

    return withOptionalRoles(joined.drop(...dropCols), {
      measures: Object.freeze([
        Object.freeze([outCol, transitionedMeasure] as const),
        Object.freeze([fxOutCol, nonAdditiveRole("FX exchange rate cannot be summed or averaged across positions or periods.")] as const),
        ...returnMeasures,
      ]),
    }).typed<
      ConvertCurrencySchema<
        SchemaOfFrame<L>,
        ConvertCurrencyOutCol<Val, BaseCcy, As, Prefix>,
        ConvertCurrencyFxCol<FxCol, Prefix>,
        Prefix,
        LocalReturn,
        [CarryCol] extends [string] ? true : [FwdCol] extends [string] ? true : false
      >
    >() as unknown as SameFrame<
      L,
      ConvertCurrencySchema<
        SchemaOfFrame<L>,
        ConvertCurrencyOutCol<Val, BaseCcy, As, Prefix>,
        ConvertCurrencyFxCol<FxCol, Prefix>,
        Prefix,
        LocalReturn,
        [CarryCol] extends [string] ? true : [FwdCol] extends [string] ? true : false
      >
    >;
}

export interface ConvertCurrencyFn {
  <
    L extends FrameLike,
    R extends MatchingFrame<L>,
    const Val extends string = string,
    const BaseCcy extends string = string,
    const As extends string | undefined = undefined,
    const FxCol extends string | undefined = undefined,
    const Prefix extends string = "",
    const LocalReturn extends string | undefined = undefined,
    const CarryCol extends string | undefined = undefined,
    const FwdCol extends string | undefined = undefined,
  >(
    base: L,
    fxRates: R,
    opts: ConvertCurrencyOptions<Val, BaseCcy, As, FxCol, Prefix, LocalReturn, CarryCol, FwdCol>,
  ): SameFrame<
    L,
    ConvertCurrencySchema<
      SchemaOfFrame<L>,
      ConvertCurrencyOutCol<Val, BaseCcy, As, Prefix>,
      ConvertCurrencyFxCol<FxCol, Prefix>,
      Prefix,
      LocalReturn,
      [CarryCol] extends [string] ? true : [FwdCol] extends [string] ? true : false
    >
  >;
  <
    R extends FrameLike,
    const Val extends string = string,
    const BaseCcy extends string = string,
    const As extends string | undefined = undefined,
    const FxCol extends string | undefined = undefined,
    const Prefix extends string = "",
    const LocalReturn extends string | undefined = undefined,
    const CarryCol extends string | undefined = undefined,
    const FwdCol extends string | undefined = undefined,
  >(
    fxRates: R,
    opts: ConvertCurrencyOptions<Val, BaseCcy, As, FxCol, Prefix, LocalReturn, CarryCol, FwdCol>,
  ): R extends { readonly sql: unknown }
    ? <S extends Schema>(
        base: Frame<S>,
      ) => Frame<
        ConvertCurrencySchema<
          S,
          ConvertCurrencyOutCol<Val, BaseCcy, As, Prefix>,
          ConvertCurrencyFxCol<FxCol, Prefix>,
          Prefix,
          LocalReturn,
          [CarryCol] extends [string] ? true : [FwdCol] extends [string] ? true : false
        >
      >
    : <S extends Schema>(
        base: LocalFrame<S>,
      ) => LocalFrame<
        ConvertCurrencySchema<
          S,
          ConvertCurrencyOutCol<Val, BaseCcy, As, Prefix>,
          ConvertCurrencyFxCol<FxCol, Prefix>,
          Prefix,
          LocalReturn,
          [CarryCol] extends [string] ? true : [FwdCol] extends [string] ? true : false
        >
      >;
}

/**
 * Multi-currency base-FX translation transform (`spec/financial-packs.md §4.4`, decision 0132):
 * backward-`asofJoin`s `base` (carrying monetary column `value`, `currency`, and `asOf`) to `fxRates`
 * (carrying `spot` quoted as `baseCurrency` per 1 unit of foreign currency, e.g. `EURUSD = 1.10`) on
 * `(currency)` and `time <= asOf`.
 *
 * - Rows already in `baseCurrency` short-circuit cleanly to `fx_rate = 1.0` and `value_base = value` with zero FX lookup miss.
 * - Optional `localReturn` emits `<prefix>local_return`, `<prefix>fx_return`, `<prefix>unhedged_return = (1 + r_loc) * (1 + r_fx) - 1`,
 *   and (when `carryRate` or `forward` is provided) `<prefix>hedged_return = local_return + carry`.
 * - Transitions the measure role on the output column to fixed `currency: baseCurrency` (preserving `snapshot` when the input
 *   column was `snapshot`, or declaring `additive` otherwise) so downstream sums across formerly mixed-currency rows succeed without `E-ROLE`.
 * - Supports both direct `macro.convertCurrency(base, fxRates, opts)` and curried `base.pipe(macro.convertCurrency(fxRates, opts))` (decision 0228).
 * - Certified causal by `checkCausal()`.
 */
export const convertCurrency: ConvertCurrencyFn = /* @__PURE__ */ takes(
  "macro.convertCurrency",
  "3 value baseCurrency currency fxCurrency on asOf time spot forward carryRate localReturn by direction tolerance allowExact tieBreak as fxCol prefix",
  ((...args: unknown[]): unknown => {
    if (args.length === 0) {
      requireFrame(undefined, "macro.convertCurrency", "base");
    }
    if (args.length === 1) {
      requireFrame(args[0], "macro.convertCurrency", "fxRates");
      fail("E-TYPE", "macro.convertCurrency() takes an options record.");
    }
    if (args.length === 2) {
      if (isFrameLike(args[1])) {
        requireFrame(args[0], "macro.convertCurrency", "base");
        fail("E-TYPE", "macro.convertCurrency() takes an options record.");
      }
      if (isPlainRecord(args[1])) {
        const fxRates = requireFrame(args[0], "macro.convertCurrency", "fxRates");
        const opts = given(args[1], "macro.convertCurrency", ...CONVERT_CURRENCY_KEYS) as unknown as ConvertCurrencyOptions;
        parseConvertCurrencyOptions(opts);
        return (base: AnyFrame) => buildConvertCurrency(base, fxRates, opts);
      }
      if (args[1] === undefined) {
        requireFrame(args[0], "macro.convertCurrency", "fxRates");
        fail("E-TYPE", "macro.convertCurrency() takes an options record.");
      }
      requireFrame(args[1], "macro.convertCurrency", "fxRates");
    }
    return buildConvertCurrency(args[0] as AnyFrame, args[1] as AnyFrame, args[2] as ConvertCurrencyOptions);
  }) as (...args: never[]) => unknown,
) as unknown as ConvertCurrencyFn;

/** Namespace bundle mirroring `@chdf/chdf/packs/macro` named exports. */
export const macro: MacroNamespace = /* @__PURE__ */ Object.freeze({
  vintageAsOf,
  vintageRoles,
  balanceSheetRoles,
  periodEndSnapshot,
  macroSurprise,
  macroQuadrant,
  regimeAttribution,
  debtDynamics,
  debtServiceRatio,
  maturityWall,
  creditFundamentals,
  fisherRealRate,
  breakevenInflation,
  forwardInflation,
  fedFundsImpliedMove,
  realExchangeRate,
  fxCarry,
  convertCurrency,
});
