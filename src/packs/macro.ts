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
  AsSchema,
  ColType,
  CountCol,
  DynamicSchema,
  Expr,
  FixedDurationInput,
  Frame,
  FrameFn,
  Measure,
  NumericKey,
  OrderSpec,
  Schema,
  ScopedRoles,
  Simplify,
  SumCol,
  TFloat,
  TStr,
  TemporalKey,
  TypeSpecs,
} from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { fail } from "../errors.ts";
import { ascSpec, count as countImpl, literal, when as whenImpl } from "../expr.ts";
import { given, takes } from "../takes.ts";
import { t as tImpl } from "../types.ts";
import { checkNumericExpr, requireCol } from "./_cols.ts";
import type { PackAsofSchema, PackFloatExpr, PackFloatFields, PackNumExpr, PackNumInput, SchemaOfFrame } from "./_types.ts";

const t = tImpl as unknown as TypeSpecs;
const count = countImpl as unknown as typeof C.count;
const lit = literal as unknown as typeof C.lit;
const when = whenImpl as unknown as typeof C.when;
const asc = ascSpec as unknown as typeof C.asc;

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
> = string extends keyof S
  ? DynamicSchema
  : string extends Regime
    ? DynamicSchema
    : string extends By
      ? DynamicSchema
      : AsSchema<
          Simplify<
            Pick<S, Regime | By> & {
              readonly obs: CountCol;
              readonly hit_rate: ColType<TFloat, true>;
              readonly ann_return: ColType<TFloat, true>;
              readonly ann_vol: ColType<TFloat, true>;
              readonly sharpe: ColType<TFloat, true>;
            }
          >
        >;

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
      : AsSchema<
          Simplify<
            Pick<S, By | Bucket> & {
              readonly maturing_principal: SumCol<S, P>;
              readonly share_of_total: ColType<TFloat, true>;
              readonly weighted_avg_coupon: ColType<TFloat, true>;
            } & ([RefiRate] extends [undefined] ? {} : { readonly rate_reset_shock: ColType<TFloat, true> })
          >
        >;

export interface VintageAsOfOptions<
  By extends string = string,
  How extends "left" | "inner" = "left" | "inner",
  RS extends string = string,
> {
  /** Point-in-time decision timestamp column on `base` (default `"date"`). */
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
  /** Optional equality join key(s) shared by `base` and `macroSeries` (e.g. `"country"` or `["country", "series_id"]`). */
  readonly by?: By | readonly By[];
  /** Optional maximum staleness tolerance (e.g. `"90d"`, `"365d"`). */
  readonly tolerance?: FixedDurationInput;
  /** Whether an exact publication timestamp match `publishedAt == asOf` is permitted (default `true`). */
  readonly allowExact?: boolean;
  /** Join mode: `"left"` (default) or `"inner"`. */
  readonly how?: How;
  /** Explicit tie-break column(s) or `"unique"` on `macroSeries` when multiple rows share `(by, publishedAt)`. */
  readonly tieBreak?: "unique" | string | readonly string[];
  /** Suffix for overlapping non-key columns from `macroSeries`. */
  readonly suffix?: RS;
}

export interface VintageRolesOptions {
  /** Publication / release timestamp column (default `"published_at"`). Sets both `eventTime` and `knownAt`. */
  readonly publishedAt?: string;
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
  /** Debt-to-income ratio `D / Y` (must be `>= 0`). */
  readonly debtToIncome: MacroNumInput;
  /** Periodic interest rate `i` (matching `maturityPeriods` periodicity; `1 + i > 0`). */
  readonly rate: MacroNumInput;
  /** Average remaining maturity in periods `s > 0`. */
  readonly maturityPeriods: MacroNumInput;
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
  /** Use exact Fisher identity `(1 + nominal) / (1 + inflation) - 1` (default `true`); `false` uses `nominal - inflation`. */
  readonly exact?: boolean;
}

export interface BreakevenInflationOptions {
  /** Nominal Treasury yield (decimal). */
  readonly nominalYield: MacroNumInput;
  /** Real TIPS / inflation-linked yield (decimal). */
  readonly realYield: MacroNumInput;
  /** Use exact Fisher breakeven `(1 + nominalYield) / (1 + realYield) - 1` (default `false`: linear `nominalYield - realYield`). */
  readonly exact?: boolean;
}

export interface ForwardInflationOptions {
  readonly nearRate: MacroNumInput;
  readonly nearTime: MacroNumInput;
  readonly farRate: MacroNumInput;
  readonly farTime: MacroNumInput;
  /** `"linear"` (default: `(T2 * r2 - T1 * r1) / (T2 - T1)`) or `"compound"` (`((1+r2)^T2 / (1+r1)^T1)^(1/(T2-T1)) - 1`). */
  readonly compounding?: "linear" | "compound";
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
  readonly impliedHikeProb: MacroFloatExpr;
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
  /** Domestic interest rate (decimal). */
  readonly domesticRate: MacroNumInput;
  /** Foreign interest rate (decimal). */
  readonly foreignRate: MacroNumInput;
  /** Optional spot FX rate (domestic per foreign, `> 0`) for forward-implied carry. */
  readonly spot?: MacroNumInput;
  /** Optional forward FX rate (domestic per foreign, `> 0`) for forward-implied carry. */
  readonly forward?: MacroNumInput;
  /** Forward tenor in years (`> 0`, default `1`). */
  readonly time?: MacroNumInput;
}

export interface FxCarryResult {
  readonly rateDiffCarry: MacroFloatExpr;
  readonly forwardImpliedCarry?: MacroFloatExpr;
}

export interface MacroNamespace {
  readonly vintageAsOf: typeof vintageAsOf;
  readonly vintageRoles: typeof vintageRoles;
  readonly balanceSheetRoles: typeof balanceSheetRoles;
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
}

function asFloatExpr(v: MacroNumInput, label: string): MacroFloatExpr {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) fail("E-TYPE", `${label} must be a finite number, got ${String(v)}.`);
    return lit(v, t.Float64) as unknown as MacroFloatExpr;
  }
  if (!v || typeof v !== "object") fail("E-TYPE", `${label} must be a numeric expression or finite number.`);
  const anyEx = v as unknown as { cast(type: unknown): MacroFloatExpr };
  if (typeof anyEx.cast !== "function") fail("E-TYPE", `${label} must be a numeric expression or finite number.`);
  checkNumericExpr(v, label);
  return anyEx.cast(t.Float64);
}

function byListOf(by: string | readonly string[] | undefined): readonly string[] {
  if (by === undefined) return [];
  return Array.isArray(by) ? by.map(ident) : [ident(by as string)];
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
  return when([[lit(false, t.Bool), lit(0, t.Float64)]], null) as unknown as MacroFloatExpr;
}

// ---------------------------------------------------------------------------
// 1. Bitemporal Point-in-Time Alignment & Role Presets (spec/financial-packs.md §4.1)
// ---------------------------------------------------------------------------

/**
 * Point-in-time alignment of a market/panel frame `base` (ordered by `asOf`, default `"date"`) with a bitemporal
 * macro vintage table `macroSeries` carrying `publishedAt` (default `"published_at"`) and optional `periodDate`
 * (default `"period_date"`).
 *
 * Joins strictly on `publishedAt <= asOf` via backward `asofJoin`, selecting the latest `periodDate` when multiple
 * reference periods are published at the same `(by, publishedAt)` timestamp. Guarantees zero revision lookahead
 * and passes `checkCausal()`.
 */
export const vintageAsOf: <
  L extends AnyFrame,
  R extends AnyFrame,
  const By extends string = never,
  const How extends "left" | "inner" = "left",
  const RS extends string = "_right",
>(
  base: L,
  macroSeries: R,
  opts?: VintageAsOfOptions<By, How, RS>,
) => Frame<VintageAsOfSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, By, How, RS>> = takes(
  "macro.vintageAsOf",
  "3 asOf publishedAt periodDate by tolerance allowExact how tieBreak suffix",
  <
    L extends AnyFrame,
    R extends AnyFrame,
    const By extends string = never,
    const How extends "left" | "inner" = "left",
    const RS extends string = "_right",
  >(
    base: L,
    macroSeries: R,
    opts: VintageAsOfOptions<By, How, RS> = {},
  ): Frame<VintageAsOfSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, By, How, RS>> => {
    const asOfCol = ident(opts.asOf ?? "date");
    const publishedAtCol = ident(opts.publishedAt ?? "published_at");
    const byList = byListOf(opts.by);
    const how = opts.how ?? "left";
    if (how !== "left" && how !== "inner") {
      fail("E-TYPE", `macro.vintageAsOf({ how }) must be "left" or "inner", got ${JSON.stringify(how)}.`);
    }
    const allowExact = opts.allowExact ?? true;
    if (typeof allowExact !== "boolean") {
      fail("E-TYPE", `macro.vintageAsOf({ allowExact }) must be a boolean, got ${String(allowExact)}.`);
    }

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

    requireCol(base, asOfCol, { caller: "macro.vintageAsOf", label: "asOf" });
    requireCol(macroSeries, publishedAtCol, { caller: "macro.vintageAsOf", label: "publishedAt" });
    for (const c of byList) {
      requireCol(base, c, { caller: "macro.vintageAsOf", label: "by" });
      requireCol(macroSeries, c, { caller: "macro.vintageAsOf", label: "by" });
    }
    if (tieBreak !== "unique") {
      const tbList = Array.isArray(tieBreak) ? tieBreak : [tieBreak];
      const tbLabel = opts.tieBreak !== undefined ? "tieBreak" : "periodDate";
      for (const c of tbList) requireCol(macroSeries, c, { caller: "macro.vintageAsOf", label: tbLabel });
    }

    let leftFrame = base.untyped();
    const leftRoles = leftFrame.roles();
    const leftHasAnnotatedTime =
      (leftRoles.roles.eventTime !== undefined && !leftRoles.inferred.includes("eventTime")) ||
      (leftRoles.roles.knownAt !== undefined && !leftRoles.inferred.includes("knownAt"));
    if (!leftHasAnnotatedTime || leftRoles.roles.eventTime === asOfCol) {
      leftFrame = leftFrame.withRoles({ eventTime: asOfCol }).untyped();
    }

    let rightFrame = macroSeries.untyped();
    const rightRoles = rightFrame.roles();
    const rightHasAnnotatedKnownAt =
      rightRoles.roles.knownAt !== undefined && !rightRoles.inferred.includes("knownAt");
    if (!rightHasAnnotatedKnownAt) {
      rightFrame = rightFrame
        .withRoles({
          knownAt: Object.freeze({ column: publishedAtCol }),
          ...(rightRoles.roles.eventTime === undefined || rightRoles.inferred.includes("eventTime")
            ? { eventTime: publishedAtCol }
            : {}),
        })
        .untyped();
    }

    return leftFrame
      .asofJoin(rightFrame, {
        ...(byList.length > 0 ? { on: byList as never } : {}),
        time: [asOfCol, publishedAtCol] as never,
        direction: "backward",
        how,
        allowExact,
        tieBreak: tieBreak as never,
        ...(opts.tolerance !== undefined ? { tolerance: opts.tolerance } : {}),
        ...(opts.suffix !== undefined ? { suffix: opts.suffix } : {}),
      })
      .typed<VintageAsOfSchema<SchemaOfFrame<L>, SchemaOfFrame<R>, By, How, RS>>();
  },
);

/**
 * Role preset for FRED/ALFRED-style bitemporal vintage tables: sets `eventTime` and `knownAt` to `publishedAt`
 * (default `"published_at"`), `entityKeys` (default `["series_id"]`), and `uniqueOrder` (default `true`).
 */
export const vintageRoles: (opts?: VintageRolesOptions) => ScopedRoles<never> = takes(
  "macro.vintageRoles",
  "1 publishedAt entityKeys uniqueOrder value unit",
  (opts: VintageRolesOptions = {}): ScopedRoles<never> => {
    const publishedAt = ident(opts.publishedAt ?? "published_at");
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
      entityKeys: Object.freeze(entityKeys),
      ...(uniqueOrder ? { uniqueOrder: true as const } : {}),
      ...(measures.length > 0 ? { measures: Object.freeze(measures) } : {}),
    });
  },
);

/**
 * Role preset for sovereign and corporate balance-sheet / income-statement tables:
 * - `stocks` -> `snapshot` (cannot be summed across periods; `rollup()` uses `last()` per `entityKeys`)
 * - `flows` -> `additive` (summed across periods and entities)
 * - `ratios` -> `ratio` (`rollup()` recomputes `sum(numerator) / sum(denominator)`)
 * - `nonAdditive` -> `nonAdditive`
 * - `currencyColumn` -> enforces `L12` currency safety on every declared measure.
 */
export const balanceSheetRoles: (opts: BalanceSheetRolesOptions) => ScopedRoles<never> = takes(
  "macro.balanceSheetRoles",
  "1 eventTime entityKeys uniqueOrder stocks flows ratios nonAdditive currencyColumn currency unit",
  (opts: BalanceSheetRolesOptions): ScopedRoles<never> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.balanceSheetRoles() takes an options record.");
    const eventTime = ident(opts.eventTime ?? "date");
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

    for (const s of opts.stocks ?? []) {
      addMeasure(s, {
        kind: "snapshot",
        entityKey: Object.freeze([...entityKeys]),
        ...commonUnit,
        ...commonCurrency,
      });
    }
    for (const f of opts.flows ?? []) {
      addMeasure(f, {
        kind: "additive",
        ...commonUnit,
        ...commonCurrency,
      });
    }
    for (const r of opts.ratios ?? []) {
      if (!r || typeof r !== "object") fail("E-TYPE", "macro.balanceSheetRoles({ ratios }) entries must be { column, numerator, denominator, scale? }.");
      given(r, "macro.balanceSheetRoles({ ratios })", "column", "numerator", "denominator", "scale");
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
    for (const n of opts.nonAdditive ?? []) {
      addMeasure(n, {
        kind: "nonAdditive",
        ...commonUnit,
        ...commonCurrency,
        reason: "Rates, yields, and price indices are non-additive across periods or entities.",
      });
    }

    return Object.freeze({
      eventTime,
      entityKeys: Object.freeze(entityKeys),
      ...(uniqueOrder ? { uniqueOrder: true as const } : {}),
      ...(measures.length > 0 ? { measures: Object.freeze(measures) } : {}),
    });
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
export const macroSurprise: <
  S extends Schema = DynamicSchema,
  const A extends NumericKey<S> = NumericKey<S>,
  const E extends NumericKey<S> = NumericKey<S>,
  const Prefix extends string = "",
>(
  opts: MacroSurpriseOptions<S, A, E, Prefix>,
) => FrameFn<S, MacroSurpriseSchema<S, Prefix>> = takes(
  "macro.macroSurprise",
  "1 actual expected on by orderBy rows minPeriods ddof prefix",
  <
    S extends Schema = DynamicSchema,
    const A extends NumericKey<S> = NumericKey<S>,
    const E extends NumericKey<S> = NumericKey<S>,
    const Prefix extends string = "",
  >(
    opts: MacroSurpriseOptions<S, A, E, Prefix>,
  ): FrameFn<S, MacroSurpriseSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.macroSurprise() takes an options record.");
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
    const orderSpec = opts.orderBy ?? (opts.on ? [asc(ident(opts.on as string))] : undefined);
    const prefix = opts.prefix ?? "";
    const surpriseCol = ident(`${prefix}surprise`);
    const zCol = ident(`${prefix}surprise_z`);

    const sLag = "__macro_ms_lag1";
    const sExp = "__macro_ms_exp";
    const sMean = "__macro_ms_mean";
    const sStd = "__macro_ms_std";

    return ((frame: Frame<S>) => {
      requireCol(frame, actualCol, { numeric: true, caller: "macro.macroSurprise", label: "actual" });
      if (expectedCol !== undefined) requireCol(frame, expectedCol, { numeric: true, caller: "macro.macroSurprise", label: "expected" });
      for (const c of byList) requireCol(frame, c, { caller: "macro.macroSurprise", label: "by" });
      if (opts.on !== undefined) requireCol(frame, opts.on as string, { caller: "macro.macroSurprise", label: "on" });
      const u = frame.untyped();
      const baseScope = {
        ...(byList.length > 0 ? { by: byList } : {}),
        ...(orderSpec !== undefined ? { orderBy: orderSpec } : {}),
      };
      const rollOpts = {
        rows,
        ...baseScope,
        minPeriods,
      };

      let withSurprise: Frame<DynamicSchema>;
      if (expectedCol !== undefined) {
        withSurprise = u
          .assign((r) => {
            const act = r[actualCol]!.cast(t.Float64).nanToNull();
            const exp = r[expectedCol]!.cast(t.Float64).nanToNull();
            return {
              [surpriseCol]: act.sub(exp),
            };
          })
          .untyped();
      } else {
        withSurprise = u
          .assign((r) => ({
            [sLag]: r[actualCol]!.cast(t.Float64).nanToNull().shift(1, baseScope as never),
          }))
          .untyped()
          .assign((r) => ({
            [sExp]: r[sLag]!.cast(t.Float64).mean().roll({ rows, ...baseScope, minPeriods: 1 } as never),
          }))
          .untyped()
          .assign((r) => {
            const act = r[actualCol]!.cast(t.Float64).nanToNull();
            const exp = r[sExp]!.cast(t.Float64);
            return {
              [surpriseCol]: when([[act.notNull().and(exp.notNull()), act.sub(exp)]], null),
            };
          })
          .untyped()
          .drop(sLag as never, sExp as never)
          .untyped();
      }

      return withSurprise
        .assign((r) => ({
          [sMean]: r[surpriseCol]!.cast(t.Float64).mean().roll(rollOpts as never),
          [sStd]: r[surpriseCol]!.cast(t.Float64).std({ ddof }).roll(rollOpts as never),
        }))
        .untyped()
        .assign((r) => {
          const surp = r[surpriseCol]!.cast(t.Float64);
          const mean = r[sMean]!.cast(t.Float64);
          const std = r[sStd]!.cast(t.Float64);
          const ok = surp.notNull().and(mean.notNull()).and(std.notNull()).and(std.gt(0));
          return {
            [zCol]: when([[ok, surp.sub(mean).div(std)]], null),
          };
        })
        .untyped()
        .drop(sMean as never, sStd as never)
        .typed<MacroSurpriseSchema<S, Prefix>>();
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
export const macroQuadrant: (opts: MacroQuadrantOptions) => Expr<TStr, true> = takes(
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
 * `obs`, `ann_return`, `ann_vol`, `sharpe`, and `hit_rate`.
 */
export const regimeAttribution: <
  S extends Schema = DynamicSchema,
  const Regime extends keyof S & string = keyof S & string,
  const By extends keyof S & string = never,
>(
  opts: RegimeAttributionOptions<S, Regime, By>,
) => FrameFn<S, RegimeAttributionSchema<S, Regime, By>> = takes(
  "macro.regimeAttribution",
  "1 regime returns by annualize riskFree ddof dropNull",
  <
    S extends Schema = DynamicSchema,
    const Regime extends keyof S & string = keyof S & string,
    const By extends keyof S & string = never,
  >(
    opts: RegimeAttributionOptions<S, Regime, By>,
  ): FrameFn<S, RegimeAttributionSchema<S, Regime, By>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.regimeAttribution() takes an options record.");
    const regimeCol = ident(opts.regime);
    const retCol = ident(opts.returns);
    const byList = byListOf(opts.by).filter((c) => c !== regimeCol);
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
    const sqrtAnn = Math.sqrt(annualize);
    const groupKeys = [regimeCol, ...byList];

    const sMean = "__macro_ra_mean";
    const sStd = "__macro_ra_std";

    return ((frame: Frame<S>) => {
      requireCol(frame, regimeCol, { caller: "macro.regimeAttribution", label: "regime" });
      requireCol(frame, retCol, { numeric: true, caller: "macro.regimeAttribution", label: "returns" });
      for (const c of byList) requireCol(frame, c, { caller: "macro.regimeAttribution", label: "by" });
      let u = frame.untyped();
      if (dropNull) {
        u = u.filter((r) => r[regimeCol]!.notNull().and(r[retCol]!.notNull())).untyped();
      }
      return u
        .groupBy(groupKeys as never)
        .agg((r) => {
          const ret = r[retCol]!.cast(t.Float64);
          const pos = when(
            [
              [ret.gt(0), lit(1, t.Float64)],
              [ret.notNull(), lit(0, t.Float64)],
            ],
            null,
          );
          return {
            obs: count(),
            [sMean]: ret.mean(),
            [sStd]: ret.std({ ddof }),
            hit_rate: pos.mean(),
          };
        })
        .untyped()
        .assign((r) => {
          const mean = r[sMean]!.cast(t.Float64);
          const std = r[sStd]!.cast(t.Float64);
          const excess = rf === 0 ? mean : mean.sub(rf);
          return {
            ann_return: mean.mul(annualize),
            ann_vol: std.mul(sqrtAnn),
            sharpe: when([[mean.notNull().and(std.notNull()).and(std.gt(0)), excess.div(std).mul(sqrtAnn)]], null),
          };
        })
        .untyped()
        .drop(sMean as never, sStd as never)
        .typed<RegimeAttributionSchema<S, Regime, By>>();
    }) as FrameFn<S, RegimeAttributionSchema<S, Regime, By>>;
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
export const debtDynamics: (opts: DebtDynamicsOptions) => DebtDynamicsResult = takes(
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
 * `DSR = (i / (1 - (1 + i)^(-s))) * (D / Y)` with smooth limit `(1 / s) * (D / Y)` when `|i| < 1e-10`.
 * Returns `NULL` when `maturityPeriods <= 0`, `1 + rate <= 0`, or `debtToIncome < 0`.
 */
export const debtServiceRatio: (opts: DebtServiceRatioOptions) => MacroFloatExpr = takes(
  "macro.debtServiceRatio",
  "1 debtToIncome rate maturityPeriods",
  (opts: DebtServiceRatioOptions): MacroFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.debtServiceRatio() takes an options record.");
    const dti = asFloatExpr(opts.debtToIncome, "debtToIncome");
    const i = asFloatExpr(opts.rate, "rate");
    const s = asFloatExpr(opts.maturityPeriods, "maturityPeriods");

    const onePlusI = i.add(1) as unknown as MacroFloatExpr;
    const valid = s.gt(0).and(onePlusI.gt(0)).and(dti.ge(0));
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
export const maturityWall: <
  S extends Schema = DynamicSchema,
  const Bucket extends keyof S & string = keyof S & string,
  const P extends NumericKey<S> = NumericKey<S>,
  const By extends keyof S & string = never,
  const RefiRate extends number | (keyof S & string) | undefined = undefined,
>(
  opts: MaturityWallOptions<S, Bucket, P, By, RefiRate>,
) => FrameFn<S, MaturityWallSchema<S, Bucket, P, By, RefiRate>> = takes(
  "macro.maturityWall",
  "1 bucket principal coupon by refiRate",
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
    const byList = byListOf(opts.by).filter((c) => c !== bucketCol);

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
      requireCol(frame, bucketCol, { caller: "macro.maturityWall", label: "bucket" });
      requireCol(frame, principalCol, { numeric: true, caller: "macro.maturityWall", label: "principal" });
      requireCol(frame, couponCol, { numeric: true, caller: "macro.maturityWall", label: "coupon" });
      for (const c of byList) requireCol(frame, c, { caller: "macro.maturityWall", label: "by" });
      if (refiCol !== undefined) requireCol(frame, refiCol, { numeric: true, caller: "macro.maturityWall", label: "refiRate" });

      const u = frame.untyped();
      const groupKeys = [...byList, bucketCol];
      const bucketed = u
        .groupBy(groupKeys as never)
        .agg((r) => {
          const p = r[principalCol]!;
          const pf = p.cast(t.Float64);
          const c = r[couponCol]!.cast(t.Float64);
          return {
            maturing_principal: p.sum(),
            [sPcSum]: pf.mul(c).sum(),
            ...(refiCol !== undefined ? { [sRefiPc]: pf.mul(r[refiCol]!.cast(t.Float64)).sum() } : {}),
          };
        })
        .untyped();

      const withTotals = bucketed
        .assign((r) => ({
          [sTotal]:
            byList.length > 0
              ? r["maturing_principal"]!.cast(t.Float64).sum().over({ by: byList as never })
              : r["maturing_principal"]!.cast(t.Float64).sum().over(),
        }))
        .untyped();

      const withMetrics = hasRefi
        ? withTotals
            .assign((r) => {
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
            .untyped()
        : withTotals
            .assign((r) => {
              const mp = r["maturing_principal"]!.cast(t.Float64);
              const tot = r[sTotal]!.cast(t.Float64);
              const pc = r[sPcSum]!.cast(t.Float64);
              return {
                share_of_total: when([[tot.gt(0), mp.div(tot)]], null),
                weighted_avg_coupon: when([[mp.gt(0), pc.div(mp)]], null),
              };
            })
            .untyped();

      return (
        refiCol !== undefined
          ? withMetrics.drop(sPcSum as never, sTotal as never, sRefiPc as never)
          : withMetrics.drop(sPcSum as never, sTotal as never)
      ).typed<MaturityWallSchema<S, Bucket, P, By, RefiRate>>();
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
export const creditFundamentals: (opts: CreditFundamentalsOptions) => CreditFundamentalsResult = takes(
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
 * - `exact: true` (default): `(1 + nominal) / (1 + inflation) - 1` (`NULL` when `1 + inflation <= 0`)
 * - `exact: false`: `nominal - inflation`.
 */
export const fisherRealRate: (opts: FisherRealRateOptions) => MacroFloatExpr = takes(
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
 * - `exact: false` (default): `nominalYield - realYield`
 * - `exact: true`: `(1 + nominalYield) / (1 + realYield) - 1` (`NULL` when `1 + realYield <= 0`).
 */
export const breakevenInflation: (opts: BreakevenInflationOptions) => MacroFloatExpr = takes(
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
 * - `"linear"` (default): `(farTime * farRate - nearTime * nearRate) / (farTime - nearTime)`
 * - `"compound"`: `((1 + farRate)^farTime / (1 + nearRate)^nearTime)^(1 / (farTime - nearTime)) - 1`
 * Returns `NULL` when `farTime <= nearTime`, `nearTime < 0`, or (under `"compound"`) `1 + rate <= 0`.
 */
export const forwardInflation: (opts: ForwardInflationOptions) => MacroFloatExpr = takes(
  "macro.forwardInflation",
  "1 nearRate nearTime farRate farTime compounding",
  (opts: ForwardInflationOptions): MacroFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.forwardInflation() takes an options record.");
    const r1 = asFloatExpr(opts.nearRate, "nearRate");
    const t1 = asFloatExpr(opts.nearTime, "nearTime");
    const r2 = asFloatExpr(opts.farRate, "farRate");
    const t2 = asFloatExpr(opts.farTime, "farTime");
    const compounding = opts.compounding ?? "linear";
    if (compounding !== "linear" && compounding !== "compound") {
      fail("E-TYPE", `macro.forwardInflation({ compounding }) must be "linear" or "compound", got ${JSON.stringify(compounding)}.`);
    }
    const dt = t2.sub(t1) as unknown as MacroFloatExpr;
    const safeDt = when([[dt.gt(0), dt]], lit(1, t.Float64)) as unknown as MacroFloatExpr;

    if (compounding === "linear") {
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
 * - `impliedHikeProb = clamp((postMeetingRate - preMeetingRate) / step, 0, 1)`
 * - `impliedCutProb = clamp((preMeetingRate - postMeetingRate) / step, 0, 1)`
 * Returns `NULL` when `meetingDay < 0 || meetingDay >= daysInMonth || daysInMonth <= 0` (and `NULL` probabilities if `step <= 0`).
 */
export const fedFundsImpliedMove: (opts: FedFundsImpliedMoveOptions) => FedFundsImpliedMoveResult = takes(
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
    const hikeInner = clamp01(moveInner.div(safeStep) as unknown as MacroFloatExpr);
    const cutInner = clamp01(moveInner.neg().div(safeStep) as unknown as MacroFloatExpr);

    return Object.freeze({
      impliedAvgRate: when([[valid, avgInner]], null) as unknown as MacroFloatExpr,
      postMeetingRate: when([[valid, postInner]], null) as unknown as MacroFloatExpr,
      expectedMoveBps: when([[valid, bpsInner]], null) as unknown as MacroFloatExpr,
      impliedHikeProb: when([[validProb, hikeInner]], null) as unknown as MacroFloatExpr,
      impliedCutProb: when([[validProb, cutInner]], null) as unknown as MacroFloatExpr,
    });
  },
);

/**
 * Real exchange rate `realFx = nominalFx * (foreignPrice / domesticPrice)` and optional PPP valuation gap
 * `pppDeviation = realFx / pppBaseline - 1` when `pppBaseline` is supplied.
 */
export const realExchangeRate: (opts: RealExchangeRateOptions) => RealExchangeRateResult = takes(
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
 * FX carry metrics:
 * - `rateDiffCarry = domesticRate - foreignRate`
 * - `forwardImpliedCarry = (forward / spot - 1) / time` (present when `spot` and `forward` are both supplied; `time` defaults to `1`).
 */
export const fxCarry: (opts: FxCarryOptions) => FxCarryResult = takes(
  "macro.fxCarry",
  "1 domesticRate foreignRate spot forward time",
  (opts: FxCarryOptions): FxCarryResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "macro.fxCarry() takes an options record.");
    const dom = asFloatExpr(opts.domesticRate, "domesticRate");
    const forR = asFloatExpr(opts.foreignRate, "foreignRate");
    const rateDiffCarry = dom.sub(forR) as unknown as MacroFloatExpr;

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
    const safeT = when([[T.gt(0), T]], lit(1, t.Float64)) as unknown as MacroFloatExpr;
    const forwardImpliedCarry = when([[valid, fwd.div(safeSpot).sub(1).div(safeT)]], null) as unknown as MacroFloatExpr;
    return Object.freeze({ rateDiffCarry, forwardImpliedCarry });
  },
);

/** Namespace bundle mirroring `@chdf/chdf/packs/macro` named exports. */
export const macro: MacroNamespace = Object.freeze({
  vintageAsOf,
  vintageRoles,
  balanceSheetRoles,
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
});
