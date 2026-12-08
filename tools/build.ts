// Build script for release-ready npm packaging (`dist/*.js`, `dist/*.d.ts`, executable `dist/cli.js`).
//
// Design (decision 0097):
// - Bundles the 5 shared ESM entry points (`index`, `guide`, `arrow`, `sealed`, `seal`)
//   with `splitting: true` so shared singletons (`ChdfError`, `codec.ts` Arrow registry, `Ex`, `TableImpl`)
//   are identical across every sub-path import while `chdf/sealed` stays 100% compiler-free and Arrow-free.
// - Preserves `import "./arrow.js"` inside `dist/index.js` so `package.json`'s
//   `"sideEffects": ["./dist/arrow.js", "./src/arrow.ts"]` retains automatic ArrowStream registration
//   in downstream bundlers while keeping pure folded exports (`model`, `local`, `source`, `ts`, `exact`)
//   tree-shakeable when unused.
// - Bundles `cli.js` as a standalone Node >=22 executable with `#!/usr/bin/env node` and mode 0755.
// - Emits clean `.d.ts` declarations backed by `spec/contracts.ts` (verified on TS 5.0 floor and TS 7.0 current).
//
// Usage:
//   npm run build                  build dist/
//   node tools/build.ts --verify   build dist/ and verify sealed isolation + all exports

import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { build, type Plugin } from "esbuild";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = resolve(ROOT, "dist");

/**
 * Keep `import "./arrow.ts"` inside `src/index.ts` as an explicit `import "./arrow.js"`
 * edge in `dist/index.js`, so `registerArrowCodec(arrowCodec)` lives directly in `dist/arrow.js`
 * (matching `package.json`'s `sideEffects`) rather than in an unlisted split chunk.
 */
const preserveArrowSideEffectPlugin: Plugin = {
  name: "preserve-arrow-side-effect",
  setup(b) {
    b.onResolve({ filter: /^\.\/arrow\.ts$/ }, (args) =>
      args.importer.endsWith("/src/index.ts") ||
      args.importer.endsWith("\\src\\index.ts") ||
      args.importer.endsWith("/src/io.ts") ||
      args.importer.endsWith("\\src\\io.ts")
        ? { path: "./arrow.js", external: true }
        : null,
    );
  },
};

function emitDeclarations(): void {
  // 1. Copy authoritative contracts as dist/contracts.d.ts (verified on TS 5.0.4 and TS 7.0.2).
  const contractsSrc = readFileSync(resolve(ROOT, "spec/contracts.ts"), "utf8");
  writeFileSync(resolve(DIST, "contracts.d.ts"), contractsSrc);

  // 2. Core entry point: `chdf` (exports all contract types + core and folded runtime values).
  writeFileSync(
    resolve(DIST, "index.d.ts"),
    `import type * as C from "./contracts.js";
export type * from "./contracts.js";

export declare class ChdfError extends Error {
  readonly code: C.ErrorCode;
  readonly fix: string;
  readonly suggestion?: string;
  readonly cause?: unknown;
  constructor(code: C.ErrorCode, message: string, options?: { readonly suggestion?: string; readonly cause?: unknown });
}

export declare const t: C.TypeSpecs;
export declare const tableRef: typeof C.tableRef;
export declare const count: typeof C.count;
export declare const rowNumber: typeof C.rowNumber;
export declare const rank: typeof C.rank;
export declare const denseRank: typeof C.denseRank;
export declare const asc: typeof C.asc;
export declare const desc: typeof C.desc;
export declare const param: C.ParamBuilder;
export declare const canonicalize: typeof C.canonicalize;
export declare const planHash: typeof C.planHash;
export declare const loadPlan: typeof C.loadPlan;
export declare const catalog: typeof C.catalog;
export declare const lit: typeof C.lit;
export declare const ago: typeof C.ago;
export declare const when: typeof C.when;
export declare const dictGet: typeof C.dictGet;
export declare const law: typeof C.law;
export declare const rolesOf: typeof C.rolesOf;
export declare const expr: typeof C.expr;
export declare const where: typeof C.where;
export declare const sql: typeof C.sql;
export declare const connect: typeof C.connect;
export declare const fn: C.FnNamespace;
export declare const aggFn: C.AggFnNamespace;
export declare const build: C.Builders;
export declare const createModel: typeof C.createModel;
export declare const summarize: typeof C.summarize;
export declare const rollup: typeof C.rollup;
export declare const validateRequest: typeof C.validateRequest;
export declare const fromRequest: typeof C.fromRequest;
export declare const semanticOverlay: typeof C.semanticOverlay;
export declare const toLocal: typeof C.toLocal;
export declare const toSource: typeof C.toSource;
export declare const parseSource: typeof C.parseSource;
export declare const ts: typeof C.ts;
export declare const exact: typeof C.exact;
export declare function wireParams(compiled: C.CompiledQuery): Readonly<Record<string, unknown>>;
`,
  );

  // 3. `chdf/guide`
  writeFileSync(
    resolve(DIST, "guide.d.ts"),
    `import type * as C from "./contracts.js";
export type { FunctionCategory, FunctionDoc, CustomFunctionDoc, CustomDocs, GuideOptions } from "./contracts.js";
export declare const guide: typeof C.guide;
export declare const functionDocs: typeof C.functionDocs;
export declare const lookupDoc: typeof C.lookupDoc;
export declare const searchDocs: typeof C.searchDocs;
export declare const help: typeof C.help;
`,
  );

  // 4. `chdf/arrow`
  writeFileSync(
    resolve(DIST, "arrow.d.ts"),
    `import type { ResultColumn, ResultMeta, Table } from "./contracts.js";

export interface ArrowMessageSpan {
  readonly at: number;
  readonly kind: string;
  readonly metaLength: number;
  readonly bodyLength: number;
  readonly next: number;
}

export interface ArrowWalkResult {
  readonly messages: readonly ArrowMessageSpan[];
  readonly end: "eos" | "boundary" | "partial" | "invalid";
  readonly at: number;
}

export interface ArrowBatchDecoder {
  push(chunk: Uint8Array): readonly Table[];
  finish(): void;
}

export interface ArrowCodec {
  readonly decode: (bytes: Uint8Array, meta: ResultMeta, expected?: readonly ResultColumn[]) => Table;
  readonly encode: (table: Table) => Uint8Array;
  readonly checkFraming: (bytes: Uint8Array) => string | null;
  readonly supportsCompression?: (kind: "lz4" | "zstd") => boolean;
  readonly createBatchDecoder?: (meta: ResultMeta, expected?: readonly ResultColumn[]) => ArrowBatchDecoder;
}

export declare function walkArrowStream(bytes: Uint8Array): ArrowWalkResult;
export declare function checkArrowFraming(bytes: Uint8Array): string | null;
export declare function decodeArrowStream(bytes: Uint8Array, meta: ResultMeta, expected?: readonly ResultColumn[]): Table;
export declare function encodeArrowStream(table: Table): Uint8Array;
export declare function createArrowBatchDecoder(meta: ResultMeta, expected?: readonly ResultColumn[]): ArrowBatchDecoder;
export declare const arrowCodec: ArrowCodec;
`,
  );

  // 5. `chdf/sealed`
  writeFileSync(
    resolve(DIST, "sealed.d.ts"),
    `import type * as C from "./contracts.js";
export type {
  BindValue,
  EndpointTransportOptions,
  SealManifest,
  SealedCall,
  SealedClient,
  SealedClientOptions,
  SealedDirectEntry,
  SealedEntry,
  SealedRouteEntry,
  SealedViewEntry,
  Transport,
} from "./contracts.js";
export declare const verifyManifest: typeof C.verifyManifest;
export declare const bindSealedParams: typeof C.bindSealedParams;
export declare const createEndpointTransport: typeof C.createEndpointTransport;
export declare const createSealedClient: typeof C.createSealedClient;
`,
  );

  // 6. `chdf/seal`
  writeFileSync(
    resolve(DIST, "seal.d.ts"),
    `import type * as C from "./contracts.js";
export type {
  AnyFrame,
  Catalog,
  ParameterOptions,
  SealManifest,
  SealOptions,
  SealOutput,
  SealTarget,
  SealableQuery,
} from "./contracts.js";
export declare const seal: typeof C.seal;
export declare const pruneHashes: typeof C.pruneHashes;
`,
  );

  // 6. `chdf/packs/qf`
  mkdirSync(resolve(DIST, "packs"), { recursive: true });
  writeFileSync(
    resolve(DIST, "packs/qf.d.ts"),
    `import type {
  Agg,
  AnyFrame,
  DynamicSchema,
  Expr,
  FixedDurationInput,
  Frame,
  FrameFn,
  NumericKey,
  OrderSpec,
  RowOf,
  Schema,
  TAny,
  TDecimal,
  TFloat,
  TInt,
  TStr,
  TemporalKey,
} from "../contracts.js";

export type QfNumExpr = Expr<TFloat, boolean> | Expr<TInt, boolean> | Expr<TDecimal, boolean> | Expr<TAny, boolean>;
export type QfNumInput = QfNumExpr | number;
export type QfFloatExpr = Expr<TFloat, boolean>;

export interface BsOptions {
  readonly spot: QfNumInput;
  readonly strike: QfNumInput;
  readonly rate: QfNumInput;
  readonly vol: QfNumInput;
  readonly time: QfNumInput;
  readonly kind?: "call" | "put" | Expr<TStr, boolean>;
  readonly dividend?: QfNumInput;
}

export interface BsGreeks {
  readonly price: QfFloatExpr;
  readonly delta: QfFloatExpr;
  readonly gamma: QfFloatExpr;
  readonly vega: QfFloatExpr;
  readonly theta: QfFloatExpr;
  readonly rho: QfFloatExpr;
  readonly vanna: QfFloatExpr;
  readonly volga: QfFloatExpr;
  readonly charm: QfFloatExpr;
  readonly speed: QfFloatExpr;
}

export interface WithBsGreeksOptions {
  readonly spot: string | number;
  readonly strike: string | number;
  readonly rate: string | number;
  readonly vol: string | number;
  readonly time: string | number;
  readonly kind?: "call" | "put" | string;
  readonly dividend?: string | number;
  readonly prefix?: string;
}

export interface SolveRootOptions<S extends Schema = DynamicSchema> {
  readonly as?: string;
  readonly f: (r: RowOf<S>, x: QfFloatExpr) => QfNumInput;
  readonly df?: (r: RowOf<S>, x: QfFloatExpr) => QfNumInput;
  readonly initial: QfNumInput | ((r: RowOf<S>) => QfNumInput);
  readonly target?: QfNumInput | ((r: RowOf<S>) => QfNumInput);
  readonly iterations?: number;
  readonly tolerance?: number;
  readonly min?: QfNumInput;
  readonly max?: QfNumInput;
  readonly nullOnNonConverged?: boolean;
}

export interface ImpliedVolOptions {
  readonly price: string | number;
  readonly spot: string | number;
  readonly strike: string | number;
  readonly rate: string | number;
  readonly time: string | number;
  readonly kind?: "call" | "put" | string;
  readonly dividend?: string | number;
  readonly as?: string;
  readonly initial?: number;
  readonly min?: number;
  readonly max?: number;
  readonly iterations?: number;
  readonly tolerance?: number;
  readonly nullOnNonConverged?: boolean;
}

export interface ExecutionVsMidOptions {
  readonly on?: string | readonly string[];
  readonly time?: string | readonly [string, string];
  readonly side?: string;
  readonly price?: string;
  readonly bid?: string;
  readonly ask?: string;
  readonly tolerance?: FixedDurationInput;
  readonly tieBreak?: "unique" | string | readonly string[];
  readonly suffix?: string;
}

export interface DrawdownOptions<
  S extends Schema = DynamicSchema,
  K extends NumericKey<S> = NumericKey<S>,
  Prefix extends string = "",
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
  As extends string = "realized_vol",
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
  readonly termVol: QfNumInput;
  readonly baseVol: QfNumInput;
  readonly termDays: QfNumInput;
  readonly eventDays?: QfNumInput;
  readonly annualize?: number;
}

export interface EventVolResult {
  readonly eventVol: QfFloatExpr;
  readonly eventMoveStd: QfFloatExpr;
  readonly eventStraddlePct: QfFloatExpr;
  readonly eventVarShare: QfFloatExpr;
}

export interface CleanVolOptions {
  readonly termVol: QfNumInput;
  readonly eventMovePct: QfNumInput;
  readonly termDays: QfNumInput;
  readonly eventDays?: QfNumInput;
  readonly annualize?: number;
  readonly moveIsStd?: boolean;
}

export interface WeightedVegaOptions {
  readonly vega: QfNumInput;
  readonly time: QfNumInput;
  readonly fulcrumDays?: number;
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

export interface VolRegimeOptions<S extends Schema = DynamicSchema, K extends NumericKey<S> = NumericKey<S>> {
  readonly price: K;
  readonly on?: TemporalKey<S>;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly rows?: number;
  readonly step?: number;
  readonly minPeriods?: number;
  readonly annualize?: number;
  readonly prefix?: string;
}

export interface ParkinsonVolOptions<
  S extends Schema = DynamicSchema,
  H extends NumericKey<S> = NumericKey<S>,
  L extends NumericKey<S> = NumericKey<S>,
  As extends string = "parkinson_vol",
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
  readonly fraction?: QfNumInput;
  readonly maxLeverage?: QfNumInput;
}

export interface KellyResult {
  readonly fullKelly: QfFloatExpr;
  readonly fraction: QfFloatExpr;
  readonly expectedGrowth: QfFloatExpr;
}

export interface BondPriceOptions {
  readonly couponRate: QfNumInput;
  readonly yield: QfNumInput;
  readonly maturity: QfNumInput;
  readonly face?: QfNumInput;
  readonly frequency?: QfNumInput;
}

export interface BondMetrics {
  readonly price: QfFloatExpr;
  readonly macaulayDuration: QfFloatExpr;
  readonly modifiedDuration: QfFloatExpr;
  readonly dv01: QfFloatExpr;
  readonly convexity: QfFloatExpr;
}

export interface BondYtmOptions {
  readonly price: string | number;
  readonly couponRate: string | number;
  readonly maturity: string | number;
  readonly face?: string | number;
  readonly frequency?: string | number;
  readonly as?: string;
  readonly initial?: number;
  readonly min?: number;
  readonly max?: number;
  readonly iterations?: number;
  readonly tolerance?: number;
  readonly nullOnNonConverged?: boolean;
}

export interface ForwardRateOptions {
  readonly nearRate: QfNumInput;
  readonly farRate: QfNumInput;
  readonly nearTime: QfNumInput;
  readonly farTime: QfNumInput;
  readonly compounding?: "continuous" | "annual";
}

export interface CurveButterflyOptions {
  readonly short: QfNumInput;
  readonly belly: QfNumInput;
  readonly long: QfNumInput;
  readonly shortWeight?: QfNumInput;
  readonly longWeight?: QfNumInput;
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
  readonly dt: QfNumInput;
}

export interface CarryRolldownResult {
  readonly carry: QfFloatExpr;
  readonly rolldown: QfFloatExpr;
  readonly total: QfFloatExpr;
}

export interface CreditTriangleOptions {
  readonly spread: QfNumInput;
  readonly recovery?: QfNumInput;
  readonly horizon?: QfNumInput;
}

export interface CreditTriangleResult {
  readonly lgd: QfFloatExpr;
  readonly hazardRate: QfFloatExpr;
  readonly survivalProb: QfFloatExpr;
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
  readonly time: string | number;
  readonly cashFlow: string | number;
  readonly zeroRate: string | number;
}

export interface ZSpreadCommonOptions {
  readonly price: string | number;
  readonly as?: string;
  readonly initial?: number;
  readonly min?: number;
  readonly max?: number;
  readonly iterations?: number;
  readonly tolerance?: number;
  readonly nullOnNonConverged?: boolean;
}

export interface ZSpreadBondOptions extends ZSpreadCommonOptions {
  readonly couponRate: string | number;
  readonly maturity: string | number;
  readonly zeroRate: string | number;
  readonly face?: string | number;
  readonly frequency?: string | number;
  readonly cashFlows?: undefined;
}

export interface ZSpreadScheduleOptions extends ZSpreadCommonOptions {
  readonly cashFlows: readonly ZSpreadCashFlow[];
  readonly compounding?: "continuous" | "periodic";
  readonly frequency?: number;
}

export type ZSpreadOptions = ZSpreadBondOptions | ZSpreadScheduleOptions;

export interface MertonCreditOptions {
  readonly assetValue: QfNumInput;
  readonly debt: QfNumInput;
  readonly rate: QfNumInput;
  readonly assetVol: QfNumInput;
  readonly time: QfNumInput;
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
> {
  readonly price: K;
  readonly by: (keyof S & string) | readonly (keyof S & string)[];
  readonly on?: TemporalKey<S>;
  readonly orderBy?: OrderSpec;
  readonly window?: FixedDurationInput;
  readonly rows?: number;
  readonly minPeriods?: number;
  readonly annualize?: number;
  readonly ddof?: 0 | 1;
  readonly method?: "log" | "simple";
  readonly zeroMean?: boolean;
  readonly budget?: keyof S & string;
  readonly targetVol?: number;
  readonly maxLeverage?: number;
  readonly prefix?: string;
}

export interface RollingBetaOptions<
  S extends Schema = DynamicSchema,
  A extends NumericKey<S> = NumericKey<S>,
  F extends NumericKey<S> = NumericKey<S>,
> {
  readonly assetReturn: A;
  readonly factorReturn: F;
  readonly on?: TemporalKey<S>;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly window?: FixedDurationInput;
  readonly rows?: number;
  readonly minPeriods?: number;
  readonly prefix?: string;
}

export interface SortinoOptions {
  readonly returns: QfNumInput;
  readonly riskFree?: number;
  readonly mar?: number;
  readonly annualize?: number;
}

export interface CalmarOptions {
  readonly returns: QfNumInput;
  readonly drawdown: QfNumInput;
  readonly annualize?: number;
}

export interface InformationRatioOptions {
  readonly returns: QfNumInput;
  readonly benchmark: QfNumInput;
  readonly annualize?: number;
  readonly ddof?: 0 | 1;
}

export declare function diff(expr: QfNumExpr, wrt: string | QfNumExpr): QfFloatExpr;
export declare function grad<const K extends readonly string[]>(
  expr: QfNumExpr,
  wrt: K,
): { readonly [P in K[number]]: QfFloatExpr };
export declare function normPdf(x: QfNumInput): QfFloatExpr;
export declare function normCdf(x: QfNumInput): QfFloatExpr;
export declare function bsPrice(opts: BsOptions): QfFloatExpr;
export declare function bsGreeks(opts: BsOptions): BsGreeks;
export declare function withBsGreeks<S extends Schema = DynamicSchema>(opts: WithBsGreeksOptions): FrameFn<S, DynamicSchema>;
export declare function solveRoot<S extends Schema = DynamicSchema>(opts: SolveRootOptions<S>): FrameFn<S, DynamicSchema>;
export declare function impliedVol<S extends Schema = DynamicSchema>(opts: ImpliedVolOptions): FrameFn<S, DynamicSchema>;
export declare function executionVsMid(trades: AnyFrame, quotes: AnyFrame, opts?: ExecutionVsMidOptions): Frame<DynamicSchema>;
export declare function drawdown<S extends Schema, K extends NumericKey<S>, Prefix extends string = "">(
  opts: DrawdownOptions<S, K, Prefix>,
): FrameFn<S, DynamicSchema>;
export declare function realizedVol<S extends Schema, K extends NumericKey<S>, As extends string = "realized_vol">(
  opts: RealizedVolOptions<S, K, As>,
): FrameFn<S, DynamicSchema>;
export declare function sharpe(opts: SharpeOptions): Agg<TFloat, true>;
export declare function forwardVol(opts: ForwardVolOptions): QfFloatExpr;
export declare function eventVol(opts: EventVolOptions): EventVolResult;
export declare function cleanVol(opts: CleanVolOptions): QfFloatExpr;
export declare function weightedVega(opts: WeightedVegaOptions): QfFloatExpr;
export declare function straddleApprox(opts: StraddleApproxOptions): QfFloatExpr;
export declare function impliedDailyMove(opts: ImpliedDailyMoveOptions): ImpliedDailyMoveResult;
export declare function normalizedSkew(opts: NormalizedSkewOptions): NormalizedSkewResult;
export declare function vrp(opts: VrpOptions): VrpResult;
export declare function optionPnlDecomp(opts: OptionPnlDecompOptions): OptionPnlDecompResult;
export declare function volRegime<S extends Schema, K extends NumericKey<S>>(
  opts: VolRegimeOptions<S, K>,
): FrameFn<S, DynamicSchema>;
export declare function parkinsonVol<
  S extends Schema,
  H extends NumericKey<S>,
  L extends NumericKey<S>,
  As extends string = "parkinson_vol",
>(opts: ParkinsonVolOptions<S, H, L, As>): FrameFn<S, DynamicSchema>;
export declare function volDrag(opts: VolDragOptions): VolDragResult;
export declare function kellyFraction(opts: KellyOptions): KellyResult;
export declare function bondPrice(opts: BondPriceOptions): QfFloatExpr;
export declare function bondMetrics(opts: BondPriceOptions): BondMetrics;
export declare function bondYtm<S extends Schema = DynamicSchema>(opts: BondYtmOptions): FrameFn<S, DynamicSchema>;
export declare function forwardRate(opts: ForwardRateOptions): QfFloatExpr;
export declare function curveButterfly(opts: CurveButterflyOptions): CurveButterflyResult;
export declare function carryRolldown(opts: CarryRolldownOptions): CarryRolldownResult;
export declare function creditTriangle(opts: CreditTriangleOptions): CreditTriangleResult;
export declare function cdsBasis(opts: CdsBasisOptions): QfFloatExpr;
export declare function dts(opts: DtsOptions): QfFloatExpr;
export declare function zSpread<S extends Schema = DynamicSchema>(opts: ZSpreadOptions): FrameFn<S, DynamicSchema>;
export declare function mertonCredit(opts: MertonCreditOptions): MertonCreditResult;
export declare function volTargetWeights<S extends Schema = DynamicSchema, K extends NumericKey<S> = NumericKey<S>>(
  opts: VolTargetWeightsOptions<S, K>,
): FrameFn<S, DynamicSchema>;
export declare function rollingBeta<
  S extends Schema = DynamicSchema,
  A extends NumericKey<S> = NumericKey<S>,
  F extends NumericKey<S> = NumericKey<S>,
>(opts: RollingBetaOptions<S, A, F>): FrameFn<S, DynamicSchema>;
export declare function sortino(opts: SortinoOptions): Agg<TFloat, true>;
export declare function calmar(opts: CalmarOptions): Agg<TFloat, true>;
export declare function informationRatio(opts: InformationRatioOptions): Agg<TFloat, true>;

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

export declare const qf: QfNamespace;
`,
  );

  // 7. `chdf/packs/otel`
  writeFileSync(
    resolve(DIST, "packs/otel.d.ts"),
    `import type {
  Agg,
  AnyFrame,
  DynamicSchema,
  Expr,
  FixedDurationInput,
  Frame,
  FrameFn,
  Schema,
  ScopedRoles,
  TAny,
  TDecimal,
  TFloat,
  TInt,
  TStr,
} from "../contracts.js";

export type OtelDurationUnit = "ns" | "us" | "ms" | "s";
export type OtelNumExpr = Expr<TFloat, boolean> | Expr<TInt, boolean> | Expr<TDecimal, boolean> | Expr<TAny, boolean>;

export interface OtelTraceColumns {
  readonly time?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly service?: string;
  readonly spanName?: string;
  readonly duration?: string;
  readonly durationUnit?: OtelDurationUnit;
  readonly status?: string;
  readonly errorCode?: string;
}

export interface OtelLogColumns {
  readonly time?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly service?: string;
  readonly severityText?: string;
  readonly severityNumber?: string;
}

export interface WithDurationMsOptions {
  readonly duration?: string;
  readonly unit?: OtelDurationUnit;
  readonly as?: string;
}

export interface RootSpansOptions {
  readonly parentSpanId?: string;
}

export interface ErrorSpansOptions {
  readonly status?: string;
  readonly errorCode?: string;
}

export interface SlowSpansOptions extends OtelTraceColumns {
  readonly thresholdMs: number;
  readonly limit?: number;
  readonly perService?: number;
}

export interface RedMetricsOptions extends OtelTraceColumns {
  readonly every?: FixedDurationInput;
  readonly tz?: string;
  readonly bucketAs?: string;
  readonly by?: string | readonly string[];
}

export interface ApdexOptions {
  readonly duration: OtelNumExpr;
  readonly targetMs: number;
  readonly unit?: OtelDurationUnit;
  readonly status?: Expr<TStr, boolean> | Expr<TAny, boolean>;
  readonly errorCode?: string;
}

export interface SloSummaryOptions extends OtelTraceColumns {
  readonly by?: string | readonly string[];
  readonly objective?: number;
  readonly maxLatencyMs?: number;
}

export interface TraceSummaryOptions extends OtelTraceColumns {}

export interface ServiceDependenciesOptions extends OtelTraceColumns {
  readonly includeSelfCalls?: boolean;
}

export interface LogSummaryOptions extends OtelLogColumns {
  readonly every?: FixedDurationInput;
  readonly tz?: string;
  readonly bucketAs?: string;
  readonly by?: string | readonly string[];
}

export interface CorrelateLogsOptions {
  readonly bySpan?: boolean;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly severityNumber?: string;
  readonly severityText?: string;
  readonly logTraceId?: string;
  readonly logSpanId?: string;
}

export declare function traceRoles(opts?: OtelTraceColumns): ScopedRoles<never>;
export declare function logRoles(opts?: OtelLogColumns): ScopedRoles<never>;
export declare function withDurationMs<S extends Schema = DynamicSchema>(opts?: WithDurationMsOptions): FrameFn<S, DynamicSchema>;
export declare function rootSpans<S extends Schema = DynamicSchema>(opts?: RootSpansOptions): FrameFn<S, S>;
export declare function errorSpans<S extends Schema = DynamicSchema>(opts?: ErrorSpansOptions): FrameFn<S, S>;
export declare function slowSpans<S extends Schema = DynamicSchema>(opts: SlowSpansOptions): FrameFn<S, DynamicSchema>;
export declare function redMetrics<S extends Schema = DynamicSchema>(opts?: RedMetricsOptions): FrameFn<S, DynamicSchema>;
export declare function apdex(opts: ApdexOptions): Agg<TFloat, true>;
export declare function sloSummary<S extends Schema = DynamicSchema>(opts?: SloSummaryOptions): FrameFn<S, DynamicSchema>;
export declare function traceSummary<S extends Schema = DynamicSchema>(opts?: TraceSummaryOptions): FrameFn<S, DynamicSchema>;
export declare function serviceDependencies(spans: AnyFrame, opts?: ServiceDependenciesOptions): Frame<DynamicSchema>;
export declare function logSummary<S extends Schema = DynamicSchema>(opts?: LogSummaryOptions): FrameFn<S, DynamicSchema>;
export declare function correlateLogs(spans: AnyFrame, logs: AnyFrame, opts?: CorrelateLogsOptions): Frame<DynamicSchema>;

export interface OtelNamespace {
  readonly traceRoles: typeof traceRoles;
  readonly logRoles: typeof logRoles;
  readonly withDurationMs: typeof withDurationMs;
  readonly rootSpans: typeof rootSpans;
  readonly errorSpans: typeof errorSpans;
  readonly slowSpans: typeof slowSpans;
  readonly redMetrics: typeof redMetrics;
  readonly apdex: typeof apdex;
  readonly sloSummary: typeof sloSummary;
  readonly traceSummary: typeof traceSummary;
  readonly serviceDependencies: typeof serviceDependencies;
  readonly logSummary: typeof logSummary;
  readonly correlateLogs: typeof correlateLogs;
}

export declare const otel: OtelNamespace;
`,
  );

  // 7b. `chdf/packs/macro`
  writeFileSync(
    resolve(DIST, "packs/macro.d.ts"),
    `import type {
  AnyFrame,
  DynamicSchema,
  Expr,
  FixedDurationInput,
  Frame,
  FrameFn,
  NumericKey,
  OrderSpec,
  Schema,
  ScopedRoles,
  TAny,
  TDecimal,
  TFloat,
  TInt,
  TStr,
  TemporalKey,
} from "../contracts.js";

export type MacroNumExpr = Expr<TFloat, boolean> | Expr<TInt, boolean> | Expr<TDecimal, boolean> | Expr<TAny, boolean>;
export type MacroNumInput = MacroNumExpr | number;
export type MacroFloatExpr = Expr<TFloat, boolean>;

export interface VintageAsOfOptions {
  readonly asOf?: string;
  readonly publishedAt?: string;
  readonly periodDate?: string | null;
  readonly by?: string | readonly string[];
  readonly tolerance?: FixedDurationInput;
  readonly allowExact?: boolean;
  readonly how?: "left" | "inner";
  readonly tieBreak?: "unique" | string | readonly string[];
  readonly suffix?: string;
}

export interface VintageRolesOptions {
  readonly publishedAt?: string;
  readonly entityKeys?: string | readonly string[];
  readonly uniqueOrder?: boolean;
  readonly value?: string;
  readonly unit?: string;
}

export interface BalanceSheetRatioDef {
  readonly column: string;
  readonly numerator: string;
  readonly denominator: string;
  readonly scale?: number;
}

export interface BalanceSheetRolesOptions {
  readonly eventTime?: string;
  readonly entityKeys?: string | readonly string[];
  readonly uniqueOrder?: boolean;
  readonly stocks?: readonly string[];
  readonly flows?: readonly string[];
  readonly ratios?: readonly BalanceSheetRatioDef[];
  readonly nonAdditive?: readonly string[];
  readonly currencyColumn?: string;
  readonly currency?: string;
  readonly unit?: string;
}

export interface MacroSurpriseOptions<
  S extends Schema = DynamicSchema,
  A extends NumericKey<S> = NumericKey<S>,
  E extends NumericKey<S> = NumericKey<S>,
> {
  readonly actual: A;
  readonly expected?: E;
  readonly on?: TemporalKey<S>;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly rows?: number;
  readonly minPeriods?: number;
  readonly ddof?: 0 | 1;
  readonly prefix?: string;
}

export interface MacroQuadrantOptions {
  readonly growth: MacroNumInput;
  readonly inflation: MacroNumInput;
  readonly growthThreshold?: MacroNumInput;
  readonly inflationThreshold?: MacroNumInput;
}

export interface RegimeAttributionOptions<S extends Schema = DynamicSchema> {
  readonly regime: keyof S & string;
  readonly returns: NumericKey<S>;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly annualize?: number;
  readonly riskFree?: number;
  readonly ddof?: 0 | 1;
  readonly dropNull?: boolean;
}

export interface DebtDynamicsOptions {
  readonly debtToGdp: MacroNumInput;
  readonly nominalRate: MacroNumInput;
  readonly nominalGrowth: MacroNumInput;
  readonly primaryBalance?: MacroNumInput;
}

export interface DebtDynamicsResult {
  readonly growthRateSpread: MacroFloatExpr;
  readonly snowball: MacroFloatExpr;
  readonly stabilizingPrimaryBalance: MacroFloatExpr;
  readonly projectedDebtChange: MacroFloatExpr;
}

export interface DebtServiceRatioOptions {
  readonly debtToIncome: MacroNumInput;
  readonly rate: MacroNumInput;
  readonly maturityPeriods: MacroNumInput;
}

export interface MaturityWallOptions<S extends Schema = DynamicSchema> {
  readonly bucket: keyof S & string;
  readonly principal: NumericKey<S>;
  readonly coupon: NumericKey<S>;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly refiRate?: number | (keyof S & string);
}

export interface CreditFundamentalsOptions {
  readonly ebitda: MacroNumInput;
  readonly interestExpense: MacroNumInput;
  readonly totalDebt: MacroNumInput;
  readonly cash?: MacroNumInput;
  readonly fixedCharges?: MacroNumInput;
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
  readonly nominal: MacroNumInput;
  readonly inflation: MacroNumInput;
  readonly exact?: boolean;
}

export interface BreakevenInflationOptions {
  readonly nominalYield: MacroNumInput;
  readonly realYield: MacroNumInput;
  readonly exact?: boolean;
}

export interface ForwardInflationOptions {
  readonly nearRate: MacroNumInput;
  readonly nearTime: MacroNumInput;
  readonly farRate: MacroNumInput;
  readonly farTime: MacroNumInput;
  readonly compounding?: "linear" | "compound";
}

export interface FedFundsImpliedMoveOptions {
  readonly futuresPrice: MacroNumInput;
  readonly preMeetingRate: MacroNumInput;
  readonly meetingDay: MacroNumInput;
  readonly daysInMonth: MacroNumInput;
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
  readonly nominalFx: MacroNumInput;
  readonly foreignPrice: MacroNumInput;
  readonly domesticPrice: MacroNumInput;
  readonly pppBaseline?: MacroNumInput;
}

export interface RealExchangeRateResult {
  readonly realFx: MacroFloatExpr;
  readonly pppDeviation?: MacroFloatExpr;
}

export interface FxCarryOptions {
  readonly domesticRate: MacroNumInput;
  readonly foreignRate: MacroNumInput;
  readonly spot?: MacroNumInput;
  readonly forward?: MacroNumInput;
  readonly time?: MacroNumInput;
}

export interface FxCarryResult {
  readonly rateDiffCarry: MacroFloatExpr;
  readonly forwardImpliedCarry?: MacroFloatExpr;
}

export declare function vintageAsOf(base: AnyFrame, macroSeries: AnyFrame, opts?: VintageAsOfOptions): Frame<DynamicSchema>;
export declare function vintageRoles(opts?: VintageRolesOptions): ScopedRoles<never>;
export declare function balanceSheetRoles(opts: BalanceSheetRolesOptions): ScopedRoles<never>;
export declare function macroSurprise<
  S extends Schema = DynamicSchema,
  A extends NumericKey<S> = NumericKey<S>,
  E extends NumericKey<S> = NumericKey<S>,
>(opts: MacroSurpriseOptions<S, A, E>): FrameFn<S, DynamicSchema>;
export declare function macroQuadrant(opts: MacroQuadrantOptions): Expr<TStr, true>;
export declare function regimeAttribution<S extends Schema = DynamicSchema>(opts: RegimeAttributionOptions<S>): FrameFn<S, DynamicSchema>;
export declare function debtDynamics(opts: DebtDynamicsOptions): DebtDynamicsResult;
export declare function debtServiceRatio(opts: DebtServiceRatioOptions): MacroFloatExpr;
export declare function maturityWall<S extends Schema = DynamicSchema>(opts: MaturityWallOptions<S>): FrameFn<S, DynamicSchema>;
export declare function creditFundamentals(opts: CreditFundamentalsOptions): CreditFundamentalsResult;
export declare function fisherRealRate(opts: FisherRealRateOptions): MacroFloatExpr;
export declare function breakevenInflation(opts: BreakevenInflationOptions): MacroFloatExpr;
export declare function forwardInflation(opts: ForwardInflationOptions): MacroFloatExpr;
export declare function fedFundsImpliedMove(opts: FedFundsImpliedMoveOptions): FedFundsImpliedMoveResult;
export declare function realExchangeRate(opts: RealExchangeRateOptions): RealExchangeRateResult;
export declare function fxCarry(opts: FxCarryOptions): FxCarryResult;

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

export declare const macro: MacroNamespace;
`,
  );

  // 7c. `chdf/packs/futures`
  writeFileSync(
    resolve(DIST, "packs/futures.d.ts"),
    `import type {
  DynamicSchema,
  Expr,
  FrameFn,
  NumericKey,
  OrderSpec,
  Schema,
  TAny,
  TDecimal,
  TFloat,
  TInt,
  TStr,
  TemporalKey,
} from "../contracts.js";

export type FuturesIntExpr =
  | Expr<TInt<8, true>, boolean>
  | Expr<TInt<8, false>, boolean>
  | Expr<TInt<16, true>, boolean>
  | Expr<TInt<16, false>, boolean>
  | Expr<TInt<32, true>, boolean>
  | Expr<TInt<32, false>, boolean>
  | Expr<TInt<64, true>, boolean>
  | Expr<TInt<64, false>, boolean>
  | Expr<TInt<128, true>, boolean>
  | Expr<TInt<128, false>, boolean>
  | Expr<TInt<256, true>, boolean>
  | Expr<TInt<256, false>, boolean>
  | Expr<TInt, boolean>;
export type FuturesNumExpr = Expr<TFloat, boolean> | FuturesIntExpr | Expr<TDecimal, boolean> | Expr<TAny, boolean>;
export type FuturesNumInput = FuturesNumExpr | number;
export type FuturesFloatExpr = Expr<TFloat, boolean>;
export type FuturesColKey<S extends Schema> = string extends keyof S ? string : keyof S & string;
export type FuturesNumKey<S extends Schema> = string extends keyof S ? string : NumericKey<S>;
export type FuturesTimeKey<S extends Schema> = string extends keyof S ? string : TemporalKey<S>;

export interface RollYieldOptions {
  readonly frontPrice: FuturesNumInput;
  readonly backPrice: FuturesNumInput;
  readonly dt: FuturesNumInput;
  readonly method?: "log" | "simple";
}

export interface RollYieldResult {
  readonly annualizedRollYield: FuturesFloatExpr;
  readonly calendarSpread: FuturesFloatExpr;
  readonly regime: Expr<TStr, true>;
}

export interface ConvenienceYieldOptions {
  readonly spot: FuturesNumInput;
  readonly future: FuturesNumInput;
  readonly rate: FuturesNumInput;
  readonly storageCost?: FuturesNumInput;
  readonly time: FuturesNumInput;
}

export interface CalendarSpreadOptions {
  readonly nearPrice: FuturesNumInput;
  readonly farPrice: FuturesNumInput;
  readonly relative?: boolean;
}

export interface CurveButterflyOptions {
  readonly front: FuturesNumInput;
  readonly belly: FuturesNumInput;
  readonly back: FuturesNumInput;
  readonly frontWeight?: FuturesNumInput;
  readonly bellyWeight?: FuturesNumInput;
  readonly backWeight?: FuturesNumInput;
}

export interface ContinuousReturnsOptions<S extends Schema = DynamicSchema> {
  readonly close: FuturesNumKey<S>;
  readonly contract: FuturesColKey<S>;
  readonly orderBy?: OrderSpec;
  readonly on?: FuturesTimeKey<S>;
  readonly by?: FuturesColKey<S> | readonly FuturesColKey<S>[];
  readonly prevContractClose?: FuturesNumKey<S>;
  readonly baseLevel?: number;
  readonly missingClose?: "carry" | "skip";
  readonly prefix?: string;
}

export interface FuturesReturnDecompOptions {
  readonly spotReturn: FuturesNumInput;
  readonly rollReturn: FuturesNumInput;
  readonly collateralReturn?: FuturesNumInput;
  readonly compounding?: "additive" | "multiplicative";
}

export interface FuturesReturnDecompResult {
  readonly spotReturn: FuturesFloatExpr;
  readonly rollReturn: FuturesFloatExpr;
  readonly collateralReturn: FuturesFloatExpr;
  readonly excessReturn: FuturesFloatExpr;
  readonly totalReturn: FuturesFloatExpr;
}

export interface PanamaAdjustOptions<S extends Schema = DynamicSchema> {
  readonly close: FuturesNumKey<S>;
  readonly contract: FuturesColKey<S>;
  readonly prevContractClose: FuturesNumKey<S>;
  readonly orderBy?: OrderSpec;
  readonly on?: FuturesTimeKey<S>;
  readonly by?: FuturesColKey<S> | readonly FuturesColKey<S>[];
  readonly as?: string;
}

export interface CrackSpreadPresetOptions {
  readonly preset: "3:2:1" | "5:3:2" | "1:1";
  readonly crude: FuturesNumInput;
  readonly gasoline?: FuturesNumInput;
  readonly distillate?: FuturesNumInput;
  readonly product?: FuturesNumInput;
  readonly gallonsPerBarrel?: FuturesNumInput;
}

export interface CrackSpreadCustomOptions {
  readonly preset?: undefined;
  readonly crude: FuturesNumInput;
  readonly gasoline: FuturesNumInput;
  readonly distillate: FuturesNumInput;
  readonly crudeRatio: FuturesNumInput;
  readonly gasRatio: FuturesNumInput;
  readonly distRatio: FuturesNumInput;
  readonly gallonsPerBarrel?: FuturesNumInput;
}

export type CrackSpreadOptions = CrackSpreadPresetOptions | CrackSpreadCustomOptions;

export interface SoybeanCrushOptions {
  readonly beans: FuturesNumInput;
  readonly meal: FuturesNumInput;
  readonly oil: FuturesNumInput;
  readonly oilUnits?: "cents_per_lb" | "dollars_per_lb";
  readonly mealYieldLb?: FuturesNumInput;
  readonly oilYieldLb?: FuturesNumInput;
}

export interface OilshareOptions {
  readonly meal: FuturesNumInput;
  readonly oil: FuturesNumInput;
  readonly oilUnits?: "cents_per_lb" | "dollars_per_lb";
  readonly mealYieldLb?: FuturesNumInput;
  readonly oilYieldLb?: FuturesNumInput;
}

export interface CattleCrushOptions {
  readonly liveCattle: FuturesNumInput;
  readonly feederCattle: FuturesNumInput;
  readonly corn: FuturesNumInput;
  readonly liveWeightLb?: FuturesNumInput;
  readonly feederWeightLb?: FuturesNumInput;
  readonly cornBushels?: FuturesNumInput;
  readonly cattleUnits?: "dollars_per_cwt" | "cents_per_lb";
}

export interface SparkSpreadOptions {
  readonly power: FuturesNumInput;
  readonly gas: FuturesNumInput;
  readonly heatRate?: FuturesNumInput;
}

export interface DarkSpreadOptions {
  readonly power: FuturesNumInput;
  readonly coal: FuturesNumInput;
  readonly heatRate?: FuturesNumInput;
  readonly carbon?: FuturesNumInput;
  readonly emissionFactor?: FuturesNumInput;
}

export interface SofrFuturesOptions {
  readonly price: FuturesNumInput;
  readonly contract?: "SR3" | "SR1";
  readonly rateVol?: FuturesNumInput;
  readonly t1?: FuturesNumInput;
  readonly t2?: FuturesNumInput;
}

export interface SofrFuturesResult {
  readonly impliedRate: FuturesFloatExpr;
  readonly dv01: FuturesFloatExpr;
  readonly convexityAdjustment: FuturesFloatExpr;
  readonly impliedForwardRate: FuturesFloatExpr;
}

export interface TreasuryBasisOptions {
  readonly cleanPrice: FuturesNumInput;
  readonly futuresPrice: FuturesNumInput;
  readonly conversionFactor: FuturesNumInput;
  readonly accruedSettle?: FuturesNumInput;
  readonly accruedDelivery?: FuturesNumInput;
  readonly interimCoupon?: FuturesNumInput;
  readonly daysToDelivery: FuturesNumInput;
  readonly repoRate: FuturesNumInput;
  readonly bondDv01?: FuturesNumInput;
  readonly dayCountBasis?: FuturesNumInput;
}

export interface TreasuryBasisResult {
  readonly invoicePrice: FuturesFloatExpr;
  readonly dirtyPrice: FuturesFloatExpr;
  readonly grossBasis: FuturesFloatExpr;
  readonly impliedRepoRate: FuturesFloatExpr;
  readonly carry: FuturesFloatExpr;
  readonly netBasis: FuturesFloatExpr;
  readonly futuresDv01?: FuturesFloatExpr;
}

export interface CheapestToDeliverOptions<S extends Schema = DynamicSchema> {
  readonly contract: FuturesColKey<S>;
  readonly date?: FuturesColKey<S>;
  readonly bondId: FuturesColKey<S>;
  readonly cleanPrice: FuturesNumKey<S>;
  readonly futuresPrice: FuturesNumKey<S>;
  readonly conversionFactor: FuturesNumKey<S>;
  readonly accruedSettle?: FuturesNumKey<S>;
  readonly accruedDelivery?: FuturesNumKey<S>;
  readonly interimCoupon?: FuturesNumKey<S>;
  readonly daysToDelivery: FuturesNumKey<S>;
  readonly repoRate: FuturesNumKey<S>;
  readonly bondDv01?: FuturesNumKey<S>;
  readonly dayCountBasis?: number;
  readonly criterion?: "max_irr" | "min_net_basis";
}

export interface PhysicalBasisOptions {
  readonly spot: FuturesNumInput;
  readonly future: FuturesNumInput;
  readonly relative?: boolean;
}

export interface SeasonalZScoreOptions<S extends Schema = DynamicSchema> {
  readonly value: FuturesNumKey<S>;
  readonly seasonKey: FuturesColKey<S>;
  readonly orderBy?: OrderSpec;
  readonly on?: FuturesTimeKey<S>;
  readonly by?: FuturesColKey<S> | readonly FuturesColKey<S>[];
  readonly years?: number;
  readonly minPeriods?: number;
  readonly ddof?: 0 | 1;
  readonly prefix?: string;
}

export interface CotIndexOptions<S extends Schema = DynamicSchema> {
  readonly long: FuturesNumKey<S>;
  readonly short: FuturesNumKey<S>;
  readonly openInterest: FuturesNumKey<S>;
  readonly orderBy?: OrderSpec;
  readonly on?: FuturesTimeKey<S>;
  readonly by?: FuturesColKey<S> | readonly FuturesColKey<S>[];
  readonly rows?: number;
  readonly minPeriods?: number;
  readonly prefix?: string;
}

export declare function rollYield(opts: RollYieldOptions): RollYieldResult;
export declare function convenienceYield(opts: ConvenienceYieldOptions): FuturesFloatExpr;
export declare function calendarSpread(opts: CalendarSpreadOptions): FuturesFloatExpr;
export declare function curveButterfly(opts: CurveButterflyOptions): FuturesFloatExpr;
export declare function continuousReturns<S extends Schema = DynamicSchema>(opts: ContinuousReturnsOptions<S>): FrameFn<S, DynamicSchema>;
export declare function futuresReturnDecomp(opts: FuturesReturnDecompOptions): FuturesReturnDecompResult;
export declare function panamaAdjust<S extends Schema = DynamicSchema>(opts: PanamaAdjustOptions<S>): FrameFn<S, DynamicSchema>;
export declare function crackSpread(opts: CrackSpreadOptions): FuturesFloatExpr;
export declare function soybeanCrush(opts: SoybeanCrushOptions): FuturesFloatExpr;
export declare function oilshare(opts: OilshareOptions): FuturesFloatExpr;
export declare function cattleCrush(opts: CattleCrushOptions): FuturesFloatExpr;
export declare function sparkSpread(opts: SparkSpreadOptions): FuturesFloatExpr;
export declare function darkSpread(opts: DarkSpreadOptions): FuturesFloatExpr;
export declare function sofrFutures(opts: SofrFuturesOptions): SofrFuturesResult;
export declare function treasuryBasis(opts: TreasuryBasisOptions): TreasuryBasisResult;
export declare function cheapestToDeliver<S extends Schema = DynamicSchema>(opts: CheapestToDeliverOptions<S>): FrameFn<S, DynamicSchema>;
export declare function physicalBasis(opts: PhysicalBasisOptions): FuturesFloatExpr;
export declare function seasonalZScore<S extends Schema = DynamicSchema>(opts: SeasonalZScoreOptions<S>): FrameFn<S, DynamicSchema>;
export declare function cotIndex<S extends Schema = DynamicSchema>(opts: CotIndexOptions<S>): FrameFn<S, DynamicSchema>;

export interface FuturesNamespace {
  readonly rollYield: typeof rollYield;
  readonly convenienceYield: typeof convenienceYield;
  readonly calendarSpread: typeof calendarSpread;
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

export declare const futures: FuturesNamespace;
`,
  );

  // 8. `chdf/ts-plugin`
  writeFileSync(
    resolve(DIST, "ts-plugin.d.ts"),
    `import type * as ts from "typescript";

export interface ChdfPluginConfig {
  readonly catalog?: string;
  readonly projectRoot?: string;
  readonly disableHoverSimplification?: boolean;
  readonly disableFormulaDiagnostics?: boolean;
  readonly inlayHints?: boolean;
}

export interface FormulaColumnInfo {
  readonly name: string;
  readonly typeText: string;
  readonly symbol?: ts.Symbol;
}

export interface FormulaDiagnostic {
  readonly code: number;
  readonly message: string;
  readonly start: number;
  readonly length: number;
  readonly replacement?: { readonly title: string; readonly newText: string; readonly spanStart?: number; readonly spanLength?: number };
}

export declare const CHDF_DIAG_FORMULA_SYNTAX: 98001;
export declare const CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE: 98002;
export declare const CHDF_DIAG_FORMULA_UNKNOWN_COLUMN: 98003;
export declare const KNOWN_SCALAR_FN_DOCS: Readonly<Record<string, string>>;
export declare const KNOWN_AGG_FN_DOCS: Readonly<Record<string, string>>;

export declare function simplifyChdfQuickInfo(
  rawDisplay: string,
  symbolName: string,
  existingDocs: string,
  frameColumns?: readonly FormulaColumnInfo[],
): { readonly display: string; readonly docs: string } | null;

export declare function analyzeFormulaTemplate(
  tagKind: "expr" | "where",
  segments: { readonly strings: readonly string[]; readonly segmentStarts: readonly number[] },
  columns: readonly FormulaColumnInfo[],
  tagStart?: number,
): FormulaDiagnostic[];

export declare function getFormulaCompletions(
  tsLib: typeof ts,
  tagKind: "expr" | "where",
  columns: readonly FormulaColumnInfo[],
  replacementSpan?: ts.TextSpan,
): ts.CompletionEntry[];

export declare function getFnCompletions(
  tsLib: typeof ts,
  kind: "scalar" | "aggregate",
  catalogFns?: { readonly scalar: readonly string[]; readonly aggregate: readonly string[] } | null,
): ts.CompletionEntry[];

export declare function createChdfLanguageServiceProxy(
  tsLib: typeof ts,
  ls: ts.LanguageService,
  config?: ChdfPluginConfig,
  projectRoot?: string,
): ts.LanguageService;

export declare function init(modules: { readonly typescript: typeof ts }): {
  create(info: {
    readonly languageService: ts.LanguageService;
    readonly config?: ChdfPluginConfig;
    readonly project?: { getCurrentDirectory?(): string };
  }): ts.LanguageService;
};
export default init;
`,
  );

  // 9. `chdf/chdb`
  writeFileSync(
    resolve(DIST, "chdb.d.ts"),
    `import type {
  CatalogTypes,
  ConnectOptions,
  Connection,
  DynamicCatalog,
  Transport,
} from "./contracts.js";

export interface ChdbTransportOptions {
  readonly path?: string;
  readonly settings?: Readonly<Record<string, string>>;
  readonly chdbModule?: unknown;
}

export interface ChdbTransport extends Transport {
  exec(statement: string): Promise<void>;
  close(): Promise<void>;
}

export interface ConnectLocalOptions extends Omit<ConnectOptions, "url" | "transport" | "auth"> {
  readonly path?: string;
  readonly settings?: Readonly<Record<string, string>>;
  readonly chdbModule?: unknown;
}

export declare function createChdbTransport(options?: ChdbTransportOptions): ChdbTransport;
export declare function connectLocal<C extends CatalogTypes = DynamicCatalog>(options?: ConnectLocalOptions): Promise<Connection<C>>;
`,
  );

  // 10. `chdf/sources`
  writeFileSync(
    resolve(DIST, "sources.d.ts"),
    `import type {
  AnyConnection,
  CatalogSnapshot,
  DynamicSchema,
  Frame,
  ResultColumn,
  Schema,
  SchemaOfSpec,
  SchemaSpec,
} from "./contracts.js";

export type SourceKind = "file" | "url" | "s3" | "sqlite" | "postgres" | "mysql" | "iceberg" | "deltaLake";

export interface SourceDescriptor {
  readonly kind: SourceKind;
  readonly sql: string;
  readonly displaySql: string;
  readonly format?: string;
  readonly compression?: string;
}

export interface OpenSourceOptions<Spec extends SchemaSpec | undefined = undefined> {
  readonly columns?: Spec;
  readonly signal?: AbortSignal;
}

export interface FileSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  readonly format?: string;
  readonly structure?: string;
  readonly compression?: string;
}

export interface UrlSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends FileSourceOptions<Spec> {
  readonly headers?: Readonly<Record<string, string>>;
}

export interface S3SourceOptions<Spec extends SchemaSpec | undefined = undefined> extends FileSourceOptions<Spec> {
  readonly namedCollection?: string;
  readonly url?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly nosign?: boolean;
}

export interface SqliteSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {}

export interface PostgresSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  readonly namedCollection?: string;
  readonly host?: string;
  readonly database?: string;
  readonly table: string;
  readonly user?: string;
  readonly password?: string;
  readonly schema?: string;
}

export interface MysqlSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  readonly namedCollection?: string;
  readonly host?: string;
  readonly database?: string;
  readonly table: string;
  readonly user?: string;
  readonly password?: string;
}

export interface LakeSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  readonly namedCollection?: string;
  readonly url?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly format?: string;
}

export declare function detectFileFormat(pathOrUrl: string): { readonly format?: string; readonly compression?: string };
export declare function redactSourceSql(sqlText: string, secrets?: readonly (string | undefined)[]): string;
export declare function fileExpr(path: string, options?: FileSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function urlExpr(url: string, options?: UrlSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function s3Expr(options: S3SourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function sqliteExpr(path: string, table: string): SourceDescriptor;
export declare function postgresExpr(options: PostgresSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function mysqlExpr(options: MysqlSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function icebergExpr(options: LakeSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function deltaLakeExpr(options: LakeSourceOptions<SchemaSpec | undefined>): SourceDescriptor;

export declare function describeSource(conn: AnyConnection, source: SourceDescriptor, signal?: AbortSignal): Promise<readonly ResultColumn[]>;

export declare function openSource<S extends Schema = DynamicSchema>(conn: AnyConnection, source: SourceDescriptor, options?: OpenSourceOptions<undefined>): Promise<Frame<S>>;
export declare function openSource<Spec extends SchemaSpec>(conn: AnyConnection, source: SourceDescriptor, options: OpenSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function file<S extends Schema = DynamicSchema>(conn: AnyConnection, path: string, options?: FileSourceOptions<undefined>): Promise<Frame<S>>;
export declare function file<Spec extends SchemaSpec>(conn: AnyConnection, path: string, options: FileSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function url<S extends Schema = DynamicSchema>(conn: AnyConnection, targetUrl: string, options?: UrlSourceOptions<undefined>): Promise<Frame<S>>;
export declare function url<Spec extends SchemaSpec>(conn: AnyConnection, targetUrl: string, options: UrlSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function s3<S extends Schema = DynamicSchema>(conn: AnyConnection, options: S3SourceOptions<undefined>): Promise<Frame<S>>;
export declare function s3<Spec extends SchemaSpec>(conn: AnyConnection, options: S3SourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function sqlite<S extends Schema = DynamicSchema>(conn: AnyConnection, path: string, table: string, options?: SqliteSourceOptions<undefined>): Promise<Frame<S>>;
export declare function sqlite<Spec extends SchemaSpec>(conn: AnyConnection, path: string, table: string, options: SqliteSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function postgres<S extends Schema = DynamicSchema>(conn: AnyConnection, options: PostgresSourceOptions<undefined>): Promise<Frame<S>>;
export declare function postgres<Spec extends SchemaSpec>(conn: AnyConnection, options: PostgresSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function mysql<S extends Schema = DynamicSchema>(conn: AnyConnection, options: MysqlSourceOptions<undefined>): Promise<Frame<S>>;
export declare function mysql<Spec extends SchemaSpec>(conn: AnyConnection, options: MysqlSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function iceberg<S extends Schema = DynamicSchema>(conn: AnyConnection, options: LakeSourceOptions<undefined>): Promise<Frame<S>>;
export declare function iceberg<Spec extends SchemaSpec>(conn: AnyConnection, options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function deltaLake<S extends Schema = DynamicSchema>(conn: AnyConnection, options: LakeSourceOptions<undefined>): Promise<Frame<S>>;
export declare function deltaLake<Spec extends SchemaSpec>(conn: AnyConnection, options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function snapshotFromSource(
  conn: AnyConnection,
  source: SourceDescriptor,
  options: { readonly database?: string; readonly table: string; readonly pulledAt?: string; readonly signal?: AbortSignal },
): Promise<CatalogSnapshot>;
`,
  );

  // 12. `chdf/io`
  writeFileSync(
    resolve(DIST, "io.d.ts"),
    `import type { DynamicSchema, Schema, SchemaOfSpec, SchemaSpec, Table } from "./contracts.js";

export interface DelimitedReadOptions<Spec extends SchemaSpec | undefined = undefined> {
  readonly delimiter?: string;
  readonly header?: boolean | readonly string[];
  readonly nullValues?: readonly string[];
  readonly columns?: Spec;
  readonly infer?: boolean;
  readonly trim?: boolean;
}

export interface RowsReadOptions<Spec extends SchemaSpec | undefined = undefined> {
  readonly columns?: Spec;
}

export interface DelimitedWriteOptions {
  readonly delimiter?: string;
  readonly header?: boolean;
  readonly nullText?: string;
  readonly lineEnding?: "\\n" | "\\r\\n";
}

export interface JsonWriteOptions {
  readonly pretty?: boolean | number;
  readonly bigintAsString?: "unsafe" | "always";
}

export declare function fromArrow<S extends Schema = DynamicSchema>(bytes: Uint8Array | ArrayBuffer): Table<S>;

export declare function fromRows<Spec extends SchemaSpec>(
  rows: readonly Record<string, unknown>[],
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromRows<S extends Schema = DynamicSchema>(
  rows: readonly Record<string, unknown>[],
  options?: RowsReadOptions<undefined>,
): Table<S>;

export declare function fromCsv<Spec extends SchemaSpec>(
  text: string,
  options: DelimitedReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromCsv<S extends Schema = DynamicSchema>(
  text: string,
  options?: DelimitedReadOptions<undefined>,
): Table<S>;

export declare function fromTsv<Spec extends SchemaSpec>(
  text: string,
  options: DelimitedReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromTsv<S extends Schema = DynamicSchema>(
  text: string,
  options?: DelimitedReadOptions<undefined>,
): Table<S>;

export declare function fromJson<Spec extends SchemaSpec>(
  input: string | readonly Record<string, unknown>[],
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromJson<S extends Schema = DynamicSchema>(
  input: string | readonly Record<string, unknown>[],
  options?: RowsReadOptions<undefined>,
): Table<S>;

export declare function fromNdjson<Spec extends SchemaSpec>(
  text: string,
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromNdjson<S extends Schema = DynamicSchema>(
  text: string,
  options?: RowsReadOptions<undefined>,
): Table<S>;

export declare function toCsv(table: Table<Schema>, options?: DelimitedWriteOptions): string;
export declare function toTsv(table: Table<Schema>, options?: DelimitedWriteOptions): string;
export declare function toJson(table: Table<Schema>, options?: JsonWriteOptions): string;
export declare function toNdjson(table: Table<Schema>, options?: Omit<JsonWriteOptions, "pretty">): string;
`,
  );
}

const SEALED_FORBIDDEN_COMPILER = [
  "src/sql.ts",
  "src/bind.ts",
  "src/frame.ts",
  "src/expr.ts",
  "src/formula.ts",
  "src/load.ts",
  "src/catalog.ts",
  "src/source.ts",
  "src/model.ts",
  "src/local.ts",
] as const;

export async function buildDist(): Promise<{
  readonly files: readonly string[];
  readonly sealedCompilerFree: boolean;
  readonly sealedArrowFree: boolean;
}> {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });

  // 1. Shared ESM build (`splitting: true` shares singletons like ChdfError & codec registry).
  const shared = await build({
    entryPoints: {
      index: resolve(ROOT, "src/index.ts"),
      guide: resolve(ROOT, "src/guide.ts"),
      arrow: resolve(ROOT, "src/arrow.ts"),
      sealed: resolve(ROOT, "src/sealed.ts"),
      seal: resolve(ROOT, "src/seal.ts"),
      "packs/qf": resolve(ROOT, "src/packs/qf.ts"),
      "packs/otel": resolve(ROOT, "src/packs/otel.ts"),
      "packs/macro": resolve(ROOT, "src/packs/macro.ts"),
      "packs/futures": resolve(ROOT, "src/packs/futures.ts"),
      chdb: resolve(ROOT, "src/chdb.ts"),
      sources: resolve(ROOT, "src/sources.ts"),
      io: resolve(ROOT, "src/io.ts"),
    },
    outdir: DIST,
    chunkNames: "chunks/[name]-[hash]",
    bundle: true,
    splitting: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: ["node:*", "chdb"],
    plugins: [preserveArrowSideEffectPlugin],
    sourcemap: true,
    metafile: true,
    logLevel: "warning",
  });

  // 2. Executable Node CLI (`chdf` bin).
  await build({
    entryPoints: [resolve(ROOT, "src/cli.ts")],
    outfile: resolve(DIST, "cli.js"),
    bundle: true,
    format: "esm",
    target: "node22",
    platform: "node",
    external: ["node:*", "chdb"],
    sourcemap: true,
    logLevel: "warning",
  });
  chmodSync(resolve(DIST, "cli.js"), 0o755);

  // 3. TypeScript Language Service Plugin (`@chdf/chdf/ts-plugin`, both ESM and CJS for tsserver).
  await build({
    entryPoints: [resolve(ROOT, "src/ts-plugin.ts")],
    outfile: resolve(DIST, "ts-plugin.js"),
    bundle: true,
    format: "esm",
    target: "node22",
    platform: "node",
    external: ["node:*", "typescript"],
    sourcemap: true,
    logLevel: "warning",
  });
  await build({
    entryPoints: [resolve(ROOT, "src/ts-plugin.ts")],
    outfile: resolve(DIST, "ts-plugin.cjs"),
    bundle: true,
    format: "cjs",
    target: "node22",
    platform: "node",
    external: ["node:*", "typescript"],
    footer: { js: "module.exports = Object.assign(module.exports.default, module.exports);" },
    sourcemap: true,
    logLevel: "warning",
  });

  // 4. Declarations (`dist/*.d.ts`).
  emitDeclarations();

  // Verify `dist/sealed.js` and its transitive chunk imports contain zero compiler modules AND zero Arrow/Flechette modules.
  const outputs = shared.metafile.outputs;
  const visited = new Set<string>();
  const queue = ["dist/sealed.js"];
  let sealedCompilerFree = true;
  let sealedArrowFree = true;
  const badCompiler: string[] = [];
  const badArrow: string[] = [];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const meta = outputs[cur];
    if (!meta) continue;
    for (const inp of Object.keys(meta.inputs)) {
      if (SEALED_FORBIDDEN_COMPILER.some((mod) => inp.endsWith(mod))) {
        sealedCompilerFree = false;
        badCompiler.push(inp);
      }
      if (inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)) {
        sealedArrowFree = false;
        badArrow.push(inp);
      }
    }
    for (const imp of meta.imports) {
      if (imp.kind === "import-statement") {
        if (imp.external) {
          if (imp.path === "./arrow.js" || /arrow|flechette/i.test(imp.path)) {
            sealedArrowFree = false;
            badArrow.push(imp.path);
          }
        } else {
          queue.push(imp.path);
        }
      }
    }
  }
  if (!sealedCompilerFree) {
    throw new Error(`dist/sealed.js pulled in compiler modules: ${badCompiler.join(", ")}`);
  }
  if (!sealedArrowFree) {
    throw new Error(`dist/sealed.js pulled in Arrow/Flechette modules: ${badArrow.join(", ")}`);
  }

  return { files: Object.keys(outputs), sealedCompilerFree, sealedArrowFree };
}

if (import.meta.main) {
  const t0 = performance.now();
  const res = await buildDist();
  const ms = Math.round(performance.now() - t0);
  console.log(
    `Built dist/ in ${ms} ms (${res.files.length} shared outputs + cli + declarations; sealed compiler-free: ${res.sealedCompilerFree}, arrow-free: ${res.sealedArrowFree}).`,
  );
}
