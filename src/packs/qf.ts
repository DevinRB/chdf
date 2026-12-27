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

import { diff, grad } from "./qf/diff.ts";
import { normPdf, normCdf, bsPrice, bsGreeks, withBsGreeks } from "./qf/bs.ts";
import { solveRoot, impliedVol } from "./qf/solver.ts";
import { executionVsMid, drawdown, realizedVol, sharpe } from "./qf/microstructure.ts";
import {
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
} from "./qf/vol.ts";
import {
  bondPrice,
  bondMetrics,
  bondYtm,
  forwardRate,
  yieldButterfly,
  curveButterfly,
  carryRolldown,
} from "./qf/fixed-income.ts";
import { creditTriangle, cdsBasis, dts, zSpread, mertonCredit } from "./qf/credit.ts";
import {
  volTargetWeights,
  rollingBeta,
  sortino,
  calmar,
  informationRatio,
  rollingSharpe,
  rollingSortino,
  portfolioExposure,
  brinsonAttribution,
  periodReturns,
} from "./qf/portfolio.ts";
import {
  varHistorical,
  cvar,
  skewness,
  kurtosis,
  cagr,
  maxDrawdownDuration,
  portfolioReturns,
  mertonInvert,
  stressGrid,
} from "./qf/tail.ts";

export type {
  QfNumExpr,
  QfNumInput,
  QfFloatExpr,
  WithBsGreeksSchema,
  SolveRootSchema,
  ImpliedVolSchema,
  BondYtmSchema,
  ZSpreadSchema,
  ExecutionVsMidSchema,
  DrawdownSchema,
  RealizedVolSchema,
  VolRegimeSchema,
  ParkinsonVolSchema,
  VolTargetWeightsSchema,
  RollingBetaSchema,
  RollingSharpeSchema,
  RollingSortinoSchema,
  PortfolioExposureSchema,
  BrinsonAttributionSchema,
  PeriodReturnsSchema,
  CvarSchema,
  MaxDrawdownDurationSchema,
  PortfolioReturnsTimeCol,
  PortfolioReturnsSchema,
  MertonInvertSchema,
  StressGridPnlCols,
  StressGridSchema,
  BsOptions,
  BsGreeksOptions,
  BsGreeks,
  WithBsGreeksOptions,
  SolveRootOptions,
  ImpliedVolOptions,
  ExecutionVsMidOptions,
  DrawdownOptions,
  RealizedVolOptions,
  SharpeOptions,
  ForwardVolOptions,
  EventVolOptions,
  EventVolResult,
  CleanVolOptions,
  WeightedVegaOptions,
  StraddleApproxOptions,
  ImpliedDailyMoveOptions,
  ImpliedDailyMoveResult,
  NormalizedSkewOptions,
  NormalizedSkewResult,
  VrpOptions,
  VrpResult,
  OptionPnlDecompOptions,
  OptionPnlDecompResult,
  VolRegimeOptions,
  ParkinsonVolOptions,
  VolDragOptions,
  VolDragResult,
  KellyOptions,
  KellyResult,
  BondPriceOptions,
  BondMetrics,
  BondYtmOptions,
  ForwardRateOptions,
  CurveButterflyOptions,
  CurveButterflyResult,
  CarryRolldownOptions,
  CarryRolldownResult,
  CreditTriangleOptions,
  CreditTriangleResult,
  CdsBasisOptions,
  DtsOptions,
  ZSpreadCashFlow,
  ZSpreadCommonOptions,
  ZSpreadBondOptions,
  ZSpreadScheduleOptions,
  ZSpreadOptions,
  MertonCreditOptions,
  MertonCreditResult,
  VolTargetWeightsOptions,
  RollingBetaOptions,
  RollingSharpeOptions,
  RollingSortinoOptions,
  PortfolioExposureOptions,
  BrinsonAttributionOptions,
  PeriodReturnsOptions,
  SortinoOptions,
  CalmarOptions,
  InformationRatioOptions,
  VarHistoricalOptions,
  CvarOptions,
  SkewnessOptions,
  KurtosisOptions,
  CagrOptions,
  MaxDrawdownDurationOptions,
  PortfolioReturnsOptions,
  MertonInvertOptions,
  StressGridOptions,
} from "./qf/types.ts";
export type { ExecutionVsMidFn } from "./qf/microstructure.ts";
export type { StressGridFn } from "./qf/tail.ts";

export { diff, grad } from "./qf/diff.ts";
export { normPdf, normCdf, bsPrice, bsGreeks, withBsGreeks } from "./qf/bs.ts";
export { solveRoot, impliedVol } from "./qf/solver.ts";
export { executionVsMid, drawdown, realizedVol, sharpe } from "./qf/microstructure.ts";
export {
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
} from "./qf/vol.ts";
export {
  bondPrice,
  bondMetrics,
  bondYtm,
  forwardRate,
  yieldButterfly,
  curveButterfly,
  carryRolldown,
} from "./qf/fixed-income.ts";
export { creditTriangle, cdsBasis, dts, zSpread, mertonCredit } from "./qf/credit.ts";
export {
  volTargetWeights,
  rollingBeta,
  sortino,
  calmar,
  informationRatio,
  rollingSharpe,
  rollingSortino,
  portfolioExposure,
  brinsonAttribution,
  periodReturns,
} from "./qf/portfolio.ts";
export {
  varHistorical,
  cvar,
  skewness,
  kurtosis,
  cagr,
  maxDrawdownDuration,
  portfolioReturns,
  mertonInvert,
  stressGrid,
} from "./qf/tail.ts";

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
  readonly rollingSharpe: typeof rollingSharpe;
  readonly rollingSortino: typeof rollingSortino;
  readonly portfolioExposure: typeof portfolioExposure;
  readonly brinsonAttribution: typeof brinsonAttribution;
  readonly periodReturns: typeof periodReturns;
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
  rollingSharpe,
  rollingSortino,
  portfolioExposure,
  brinsonAttribution,
  periodReturns,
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
