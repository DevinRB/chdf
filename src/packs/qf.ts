// Quantitative finance pack (`@chdf/chdf/packs/qf`, §3.2, §5.6; #49, decision 0113).
//
// Pure functions expanding eagerly to core chdf Expr, Agg, and Frame nodes:
// - Symbolic differentiation (`diff`, `grad`) over core numeric Expr ASTs with constant folding
// - Black-Scholes-Merton normal PDF/CDF, European option pricing, and analytical Greeks (`normPdf`, `normCdf`, `bsPrice`, `bsGreeks`)
// - Linear-AST Newton-Raphson root solver & Black-Scholes implied volatility with structured diagnostics (`solveRoot`, `impliedVol`)
// - Causal microstructure & portfolio transforms (`executionVsMid`, `drawdown`, `realizedVol`, `sharpe`)
//
// Zero runtime dependencies, zero prototype patching, zero custom IR nodes.
//
// Citations:
// - Volatility surface, term-structure, event-variance, regime, and sizing notes: https://moontowermeta.com/

import type {
  Agg,
  AnyFrame,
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
  TAny,
  TBool,
  TDecimal,
  TFloat,
  TInt,
  TStr,
  TemporalKey,
  TypeSpecs,
  TypeText,
  Typed,
  ValidType,
} from "../../spec/contracts.ts";
import type * as C from "../../spec/contracts.ts";
import { allowedCalls, fnName, ident } from "../classify.ts";
import { fail } from "../errors.ts";
import { Ex, ascSpec, isDeferred, literal, serverCall, typeSpec, when as whenImpl } from "../expr.ts";
import { loadExpr } from "../load.ts";
import { takes } from "../takes.ts";
import { t as tImpl } from "../types.ts";

const t = tImpl as unknown as TypeSpecs;
const lit = literal as unknown as typeof C.lit;
const when = whenImpl as unknown as typeof C.when;
const asc = ascSpec as unknown as typeof C.asc;
const callFloat = (name: string, ...args: readonly unknown[]): QfFloatExpr => {
  const ex = serverCall(fnName(name), args, false);
  allowedCalls.add(ex.node);
  return (ex as unknown as { as(ty: unknown): QfFloatExpr }).as(t.Float64);
};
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
  /** Cross sensitivity `d(delta)/d(vol) = d(vega)/d(spot)` (spot-vol correlation sensitivity). */
  readonly vanna: QfFloatExpr;
  /** Volatility convexity `d^2(price)/d(vol)^2 = d(vega)/d(vol)` (a.k.a. vomma). */
  readonly volga: QfFloatExpr;
  /** Delta decay `-d(delta)/d(time)`. */
  readonly charm: QfFloatExpr;
  /** Gamma sensitivity `d(gamma)/d(spot)`. */
  readonly speed: QfFloatExpr;
}

export interface SolveRootOptions<S extends Schema = DynamicSchema> {
  /** Output column base name (default `"value"`, producing `"value"`, `"residual"`, `"converged"`; when set to e.g. `"iv"`, produces `"iv"`, `"iv_residual"`, `"iv_converged"`). */
  readonly as?: string;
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
}

export interface ImpliedVolOptions {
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
  readonly as?: string;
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

export interface VolRegimeOptions<S extends Schema = DynamicSchema, K extends NumericKey<S> = NumericKey<S>> {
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

export interface QfNamespace {
  readonly diff: typeof diff;
  readonly grad: typeof grad;
  readonly normPdf: typeof normPdf;
  readonly normCdf: typeof normCdf;
  readonly bsPrice: typeof bsPrice;
  readonly bsGreeks: typeof bsGreeks;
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
        suggestion: "Differentiate smooth numeric expressions (+, -, *, /, pow, neg, abs, exp, log, sqrt, sin, cos, tan, erf, erfc).",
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
        const term1 = mkBin("MUL", dv, mkCall("log", u));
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

    case "call": {
      const name = String(node.fn);
      const args = node.args;
      if (args.length === 1) {
        const u = toFloatNode(args[0]!);
        const du = diffNode(args[0]!, wrt);
        if (constOf(du) === 0) return ZERO;
        if (name === "exp") return mkBin("MUL", mkCall("exp", u), du);
        if (name === "log" || name === "ln") return mkBin("DIV", du, u);
        if (name === "log2") return mkBin("DIV", du, mkBin("MUL", u, f64Lit(Math.LN2)));
        if (name === "log10") return mkBin("DIV", du, mkBin("MUL", u, f64Lit(Math.LN10)));
        if (name === "sqrt") return mkBin("DIV", du, mkBin("MUL", TWO, mkCall("sqrt", u)));
        if (name === "sin") return mkBin("MUL", mkCall("cos", u), du);
        if (name === "cos") return mkBin("MUL", mkNeg(mkCall("sin", u)), du);
        if (name === "tan") {
          const c = mkCall("cos", u);
          return mkBin("DIV", du, mkBin("MUL", c, c));
        }
        if (name === "erf") {
          return mkBin("MUL", mkBin("MUL", f64Lit(TWO_OVER_SQRT_PI), mkCall("exp", mkNeg(mkBin("MUL", u, u)))), du);
        }
        if (name === "erfc") {
          return mkBin("MUL", mkBin("MUL", f64Lit(-TWO_OVER_SQRT_PI), mkCall("exp", mkNeg(mkBin("MUL", u, u)))), du);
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
  const expTerm = callFloat("exp", xf.mul(xf).mul(-0.5));
  return expTerm.mul(INV_SQRT_2PI) as unknown as QfFloatExpr;
});

/** Standard normal CDF: `0.5 * erfc(-x / sqrt(2))` as a core Float64 `Expr`. */
export const normCdf: (x: QfNumInput) => QfFloatExpr = takes("qf.normCdf", 1, (x: QfNumInput): QfFloatExpr => {
  const xf = asFloatExpr(x, "normCdf(x)");
  const erfcTerm = callFloat("erfc", xf.mul(-INV_SQRT_2));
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

  const sqrtT = callFloat("sqrt", T);
  const volSqrtT = sigma.mul(sqrtT) as unknown as QfFloatExpr;
  const logSK = callFloat("log", S.div(K));
  const halfVolSq = sigma.mul(sigma).mul(0.5) as unknown as QfFloatExpr;
  const d1 = logSK.add(r.sub(q).add(halfVolSq).mul(T)).div(volSqrtT) as unknown as QfFloatExpr;
  const d2 = d1.sub(volSqrtT) as unknown as QfFloatExpr;

  const discR = callFloat("exp", r.mul(T).neg());
  const discQ = opts.dividend !== undefined ? callFloat("exp", q.mul(T).neg()) : (lit(1, t.Float64) as unknown as QfFloatExpr);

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

  return { S, K, r, q, sigma, T, sqrtT, volSqrtT, d1, d2, discR, discQ, nd1, nd2, nNegD1, nNegD2, pdfD1, callPrice, putPrice, pick };
}

/** Black-Scholes-Merton European option price as a pure core Float64 `Expr` (§5.6, decision 0113). */
export const bsPrice: (opts: BsOptions) => QfFloatExpr = takes("qf.bsPrice", 1, (opts: BsOptions): QfFloatExpr => {
  const p = bsParts(opts);
  return p.pick(p.callPrice, p.putPrice);
});

/** Black-Scholes-Merton price and analytical 1st- and 2nd-order Greeks (`price`, `delta`, `gamma`, `vega`, `theta`, `rho`, `vanna`, `volga`, `charm`, `speed`). */
export const bsGreeks: (opts: BsOptions) => BsGreeks = takes("qf.bsGreeks", 1, (opts: BsOptions): BsGreeks => {
  const p = bsParts(opts);
  const price = p.pick(p.callPrice, p.putPrice);
  const callDelta = p.discQ.mul(p.nd1) as unknown as QfFloatExpr;
  const putDelta = p.discQ.mul(p.nd1.sub(1)) as unknown as QfFloatExpr;
  const delta = p.pick(callDelta, putDelta);

  const gamma = p.discQ.mul(p.pdfD1).div(p.S.mul(p.volSqrtT)) as unknown as QfFloatExpr;
  const vega = p.S.mul(p.discQ).mul(p.pdfD1).mul(p.sqrtT) as unknown as QfFloatExpr;

  const commonTheta = p.S.mul(p.discQ).mul(p.pdfD1).mul(p.sigma).div(p.sqrtT.mul(2)).neg() as unknown as QfFloatExpr;
  const callTheta = commonTheta
    .sub(p.r.mul(p.K).mul(p.discR).mul(p.nd2))
    .add(p.q.mul(p.S).mul(p.discQ).mul(p.nd1)) as unknown as QfFloatExpr;
  const putTheta = commonTheta
    .add(p.r.mul(p.K).mul(p.discR).mul(p.nNegD2))
    .sub(p.q.mul(p.S).mul(p.discQ).mul(p.nNegD1)) as unknown as QfFloatExpr;
  const theta = p.pick(callTheta, putTheta);

  const callRho = p.K.mul(p.T).mul(p.discR).mul(p.nd2) as unknown as QfFloatExpr;
  const putRho = p.K.mul(p.T).mul(p.discR).mul(p.nNegD2).neg() as unknown as QfFloatExpr;
  const rho = p.pick(callRho, putRho);

  // Higher-order Greeks (vanna, volga, charm, speed):
  const vanna = p.discQ.mul(p.pdfD1).mul(p.d2).div(p.sigma).neg() as unknown as QfFloatExpr;
  const volga = vega.mul(p.d1).mul(p.d2).div(p.sigma) as unknown as QfFloatExpr;
  const charmCommon = p.discQ
    .mul(p.pdfD1)
    .mul(p.r.sub(p.q).mul(p.T).mul(2).sub(p.d2.mul(p.volSqrtT)))
    .div(p.T.mul(p.volSqrtT).mul(2)) as unknown as QfFloatExpr;
  const callCharm = p.q.mul(p.discQ).mul(p.nd1).sub(charmCommon) as unknown as QfFloatExpr;
  const putCharm = p.q.mul(p.discQ).mul(p.nNegD1).neg().sub(charmCommon) as unknown as QfFloatExpr;
  const charm = p.pick(callCharm, putCharm);
  const speed = gamma.div(p.S).mul(p.d1.div(p.volSqrtT).add(1)).neg() as unknown as QfFloatExpr;

  return Object.freeze({ price, delta, gamma, vega, theta, rho, vanna, volga, charm, speed });
});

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
export const solveRoot: <S extends Schema = DynamicSchema>(opts: SolveRootOptions<S>) => FrameFn<S, DynamicSchema> = takes(
  "qf.solveRoot",
  1,
  <S extends Schema = DynamicSchema>(opts: SolveRootOptions<S>): FrameFn<S, DynamicSchema> => {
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
          return {
            [outName]: x,
            [residualName]: residual,
            [convergedName]: residual.abs().le(tolerance),
          };
        })
        .untyped();

      return cur.drop(scratchX as never, scratchFx as never, scratchDfx as never, scratchStep as never).untyped();
    }) as FrameFn<S, DynamicSchema>;
  },
);

/**
 * Solve Black-Scholes implied volatility per row via safeguarded Newton-Raphson with analytical Vega,
 * precomputing loop-invariant discount and moneyness terms once so SQL stays compact and strictly O(iterations).
 * Returns structured diagnostics (`<as>`, `<as>_residual`, `<as>_converged`; default `as: "iv"`).
 */
export const impliedVol: <S extends Schema = DynamicSchema>(opts: ImpliedVolOptions) => FrameFn<S, DynamicSchema> = takes(
  "qf.impliedVol",
  1,
  <S extends Schema = DynamicSchema>(opts: ImpliedVolOptions): FrameFn<S, DynamicSchema> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.impliedVol() takes an options record.");
    const iterations = opts.iterations ?? 10;
    if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 16) {
      fail("E-TYPE", `qf.impliedVol({ iterations }) must be an integer between 1 and 16, got ${String(iterations)}.`);
    }
    const tolerance = opts.tolerance ?? 1e-8;
    if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance <= 0) {
      fail("E-TYPE", `qf.impliedVol({ tolerance }) must be a positive finite number, got ${String(tolerance)}.`);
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
          const discR = callFloat("exp", rate.mul(T).neg());
          const discQ = opts.dividend !== undefined ? callFloat("exp", div.mul(T).neg()) : (lit(1, t.Float64) as unknown as QfFloatExpr);
          return {
            [sSDq]: S.mul(discQ),
            [sKDr]: K.mul(discR),
            [sSqrtT]: callFloat("sqrt", T),
            [sLogDrift]: callFloat("log", S.div(K)).add(rate.sub(div).mul(T)),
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
          return {
            [outName]: x,
            [residualName]: residual,
            [convergedName]: residual.abs().le(tolerance),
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
        .untyped();
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 4. Microstructure & portfolio transforms
// ---------------------------------------------------------------------------

/**
 * Join `trades` to `quotes` with a causal backward `asofJoin` and compute quote `mid`, `spread`,
 * signed `slippage` (`+1` for buy, `-1` for sell), and `slippage_bps` (`spec/contracts.ts` §12).
 */
export const executionVsMid: (trades: AnyFrame, quotes: AnyFrame, opts?: ExecutionVsMidOptions) => Frame<DynamicSchema> = takes(
  "qf.executionVsMid",
  "3 on time side price bid ask tolerance tieBreak suffix",
  (trades: AnyFrame, quotes: AnyFrame, opts: ExecutionVsMidOptions = {}): Frame<DynamicSchema> => {
    const on = opts.on ?? "sym";
    const time = opts.time ?? ["ts", "ts"];
    const priceCol = ident(opts.price ?? "px");
    const bidCol = ident(opts.bid ?? "bid");
    const askCol = ident(opts.ask ?? "ask");
    const sideCol = opts.side ? ident(opts.side) : undefined;
    const tieBreak = opts.tieBreak ?? "unique";

    const joined = (trades as Frame<DynamicSchema>)
      .untyped()
      .asofJoin((quotes as Frame<DynamicSchema>).untyped(), {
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
        const bid = r[bidCol]!.cast(t.Float64);
        const ask = r[askCol]!.cast(t.Float64);
        const px = r[priceCol]!.cast(t.Float64);
        const mid = bid.add(ask).mul(0.5);
        const spread = ask.sub(bid);
        const rawSlip = px.sub(mid);
        const slippage = sideCol
          ? when([[r[sideCol]!.cast(t.String).str.lower().eq("sell"), rawSlip.neg()]], rawSlip)
          : rawSlip;
        const slippageBps = when([[mid.gt(0), slippage.div(mid).mul(10_000)]], lit(0, t.Float64));
        return {
          mid,
          spread,
          slippage,
          slippage_bps: slippageBps,
        };
      })
      .untyped();
  },
);

/**
 * Causal running peak and drawdown (`<prefix>peak`, `<prefix>drawdown`, `<prefix>drawdown_pct`).
 * Certified causal by `checkCausal()`.
 */
export const drawdown: <S extends Schema, K extends NumericKey<S>, Prefix extends string = "">(
  opts: DrawdownOptions<S, K, Prefix>,
) => FrameFn<S, DynamicSchema> = takes(
  "qf.drawdown",
  1,
  <S extends Schema, K extends NumericKey<S>, Prefix extends string = "">(opts: DrawdownOptions<S, K, Prefix>): FrameFn<S, DynamicSchema> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.drawdown() takes an options record.");
    const valCol = ident(opts.value);
    const prefix = opts.prefix ?? "";
    const peakName = `${prefix}peak`;
    const ddName = `${prefix}drawdown`;
    const ddPctName = `${prefix}drawdown_pct`;
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const orderSpec = opts.orderBy ?? (opts.on ? [asc(ident(opts.on as string))] : undefined);

    return ((frame: Frame<S>) => {
      const u = frame.untyped();
      const cumOpts = {
        ...(byList ? { by: byList } : {}),
        ...(orderSpec ? { orderBy: orderSpec } : {}),
      };
      return u
        .assign((r) => ({
          [peakName]: r[valCol]!.cast(t.Float64).max().cum(cumOpts),
        }))
        .untyped()
        .assign((r) => {
          const v = r[valCol]!.cast(t.Float64);
          const pk = r[peakName]!.cast(t.Float64);
          const dd = v.sub(pk);
          const ddPct = when([[pk.gt(0), dd.div(pk)]], lit(0, t.Float64));
          return {
            [ddName]: dd,
            [ddPctName]: ddPct,
          };
        })
        .untyped();
    }) as FrameFn<S, DynamicSchema>;
  },
);

/**
 * Causal trailing realized volatility over log-returns (`ln(p_t / p_{t-1})`), annualized by `sqrt(annualize)`
 * (default `252`). Certified causal by `checkCausal()`.
 */
export const realizedVol: <S extends Schema, K extends NumericKey<S>, As extends string = "realized_vol">(
  opts: RealizedVolOptions<S, K, As>,
) => FrameFn<S, DynamicSchema> = takes(
  "qf.realizedVol",
  1,
  <S extends Schema, K extends NumericKey<S>, As extends string = "realized_vol">(opts: RealizedVolOptions<S, K, As>): FrameFn<S, DynamicSchema> => {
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
      const u = frame.untyped();
      const shiftOpts = {
        ...(byList ? { by: byList } : {}),
        ...(orderSpec ? { orderBy: orderSpec } : {}),
      };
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
      const withRet = u
        .assign((r) => {
          const px = r[priceCol]!.cast(t.Float64);
          const prev = px.shift(1, shiftOpts);
          const retExpr =
            method === "simple"
              ? when([[prev.notNull().and(prev.gt(0)), px.sub(prev).div(prev)]], null)
              : when([[prev.notNull().and(prev.gt(0)).and(px.gt(0)), callFloat("log", px.div(prev))]], null);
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
              [outCol]: when([[m.notNull().and(m.ge(0)), callFloat("sqrt", m).mul(scale)]], null),
            };
          })
          .untyped()
          .drop(scratchRet as never, scratchRetSq as never, scratchMeanSq as never)
          .untyped();
      }

      return withRet
        .assign((r) => ({
          [outCol]: r[scratchRet]!.cast(t.Float64).std({ ddof: opts.ddof ?? 1 }).roll(rollOpts as never).mul(scale),
        }))
        .untyped()
        .drop(scratchRet as never)
        .untyped();
    }) as FrameFn<S, DynamicSchema>;
  },
);

/**
 * Annualized Sharpe ratio aggregate reduction: `((mean(r) - rf) / std(r)) * sqrt(annualize)`.
 * Composes directly inside `.agg(...)` or `.groupBy(...).agg(...)`.
 */
export const sharpe: (opts: SharpeOptions) => Agg<TFloat, true> = takes("qf.sharpe", 1, (opts: SharpeOptions): Agg<TFloat, true> => {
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
});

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
  1,
  (opts: ForwardVolOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.forwardVol() takes an options record.");
    const nearV = asFloatExpr(opts.nearVol, "nearVol");
    const farV = asFloatExpr(opts.farVol, "farVol");
    const nearT = asFloatExpr(opts.nearTime, "nearTime");
    const farT = asFloatExpr(opts.farTime, "farTime");
    const dt = farT.sub(nearT) as unknown as QfFloatExpr;
    const fwdVar = farV.mul(farV).mul(farT).sub(nearV.mul(nearV).mul(nearT)).div(dt) as unknown as QfFloatExpr;
    const valid = dt.gt(0).and(nearT.ge(0)).and(nearV.ge(0)).and(farV.ge(0)).and(fwdVar.ge(0));
    return when([[valid, callFloat("sqrt", fwdVar)]], null) as unknown as QfFloatExpr;
  },
);

/**
 * Extract implied event volatility, 1-SD event move, ATM straddle/MAD move (`sqrt(2/pi) * eventMoveStd`),
 * and event share of total term variance from a term volatility and clean non-event base volatility.
 */
export const eventVol: (opts: EventVolOptions) => EventVolResult = takes(
  "qf.eventVol",
  1,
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

    const evVolExpr = when([[valid, callFloat("sqrt", evTotalVar.div(eventD))]], null) as unknown as QfFloatExpr;
    const evStdExpr = when([[valid, callFloat("sqrt", evTotalVar.div(annualize))]], null) as unknown as QfFloatExpr;
    const evStraddleExpr = when(
      [[valid, callFloat("sqrt", evTotalVar.div(annualize)).mul(SQRT_2_OVER_PI)]],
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
  1,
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
    return when([[valid, callFloat("sqrt", remVar.div(cleanDays))]], null) as unknown as QfFloatExpr;
  },
);

/**
 * Term-structure-normalized weighted vega: `vega * sqrt((fulcrumDays / annualize) / time)`.
 * Normalizes vega exposures across maturities to a common fulcrum tenor (default 30d / 365).
 */
export const weightedVega: (opts: WeightedVegaOptions) => QfFloatExpr = takes(
  "qf.weightedVega",
  1,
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
    return when([[T.gt(0), vega.mul(callFloat("sqrt", lit(fulcrumT, t.Float64).div(T)))]], null) as unknown as QfFloatExpr;
  },
);

/**
 * ATM straddle price approximation: `sqrt(2 / pi) * spot * vol * sqrt(time)` (~`0.7979 * S * sigma * sqrt(T)`).
 */
export const straddleApprox: (opts: StraddleApproxOptions) => QfFloatExpr = takes(
  "qf.straddleApprox",
  1,
  (opts: StraddleApproxOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.straddleApprox() takes an options record.");
    const S = asFloatExpr(opts.spot, "spot");
    const sigma = asFloatExpr(opts.vol, "vol");
    const T = asFloatExpr(opts.time, "time");
    const valid = S.ge(0).and(sigma.ge(0)).and(T.ge(0));
    return when([[valid, S.mul(sigma).mul(callFloat("sqrt", T)).mul(SQRT_2_OVER_PI)]], null) as unknown as QfFloatExpr;
  },
);

/**
 * Implied 1-day standard deviation (`vol / sqrt(annualize)`) and 1-day ATM straddle/MAD breakeven
 * (`sqrt(2 / pi) * dailyStd`). Pass `annualize: 256` for the exact Rule-of-16 (`vol / 16`).
 */
export const impliedDailyMove: (opts: ImpliedDailyMoveOptions) => ImpliedDailyMoveResult = takes(
  "qf.impliedDailyMove",
  1,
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
  1,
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
        [[valid, callFloat("log", K.div(S)).div(atmV.mul(callFloat("sqrt", T)))]],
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
export const vrp: (opts: VrpOptions) => VrpResult = takes("qf.vrp", 1, (opts: VrpOptions): VrpResult => {
  if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.vrp() takes an options record.");
  const iv = asFloatExpr(opts.impliedVol, "impliedVol");
  const rv = asFloatExpr(opts.realizedVol, "realizedVol");
  const volSpread = iv.sub(rv) as unknown as QfFloatExpr;
  const volRatio = when([[rv.gt(0), iv.div(rv)]], null) as unknown as QfFloatExpr;
  const varSpread = iv.mul(iv).sub(rv.mul(rv)) as unknown as QfFloatExpr;
  return Object.freeze({ volSpread, volRatio, varSpread });
});

/**
 * First- and second-order options P&L decomposition including realized-vol (`gamma + theta`),
 * theoretical delta-hedged variance P&L (`0.5 * gamma * (dSpot^2 - (spot * vol)^2 * dt)`),
 * optional `vannaPnl`, `volgaPnl`, and `unexplainedPnl`.
 */
export const optionPnlDecomp: (opts: OptionPnlDecompOptions) => OptionPnlDecompResult = takes(
  "qf.optionPnlDecomp",
  1,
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
export const volRegime: <S extends Schema, K extends NumericKey<S>>(
  opts: VolRegimeOptions<S, K>,
) => FrameFn<S, DynamicSchema> = takes(
  "qf.volRegime",
  1,
  <S extends Schema, K extends NumericKey<S>>(opts: VolRegimeOptions<S, K>): FrameFn<S, DynamicSchema> => {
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
          const px = r[priceCol]!.cast(t.Float64);
          const p1 = px.shift(1, shiftOpts);
          const pk = px.shift(step, shiftOpts);
          return {
            [sR1]: when([[p1.notNull().and(p1.gt(0)).and(px.gt(0)), callFloat("log", px.div(p1))]], null),
            [sRk]: when([[pk.notNull().and(pk.gt(0)).and(px.gt(0)), callFloat("log", px.div(pk))]], null),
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
            [rvDailyName]: when([[m1.notNull().and(m1.ge(0)), callFloat("sqrt", m1.mul(annualize))]], null),
            [rvSlowName]: when([[mk.notNull().and(mk.ge(0)), callFloat("sqrt", mk.mul(annualize / step))]], null),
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
        .untyped();
    }) as FrameFn<S, DynamicSchema>;
  },
);

/**
 * Causal trailing Parkinson (1980) high-low range volatility estimator:
 * `sqrt((annualize / (4 * ln(2))) * mean(ln(high / low)^2))`.
 * Certified causal by `checkCausal()`.
 */
export const parkinsonVol: <
  S extends Schema,
  H extends NumericKey<S>,
  L extends NumericKey<S>,
  As extends string = "parkinson_vol",
>(
  opts: ParkinsonVolOptions<S, H, L, As>,
) => FrameFn<S, DynamicSchema> = takes(
  "qf.parkinsonVol",
  1,
  <S extends Schema, H extends NumericKey<S>, L extends NumericKey<S>, As extends string = "parkinson_vol">(
    opts: ParkinsonVolOptions<S, H, L, As>,
  ): FrameFn<S, DynamicSchema> => {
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
          const h = r[highCol]!.cast(t.Float64);
          const l = r[lowCol]!.cast(t.Float64);
          return {
            [sHl]: when([[h.gt(0).and(l.gt(0)).and(h.ge(l)), callFloat("log", h.div(l))]], null),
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
            [outCol]: when([[m.notNull().and(m.ge(0)), callFloat("sqrt", m.mul(annualize / PARKINSON_DENOM))]], null),
          };
        })
        .untyped()
        .drop(sHl as never, sHlSq as never, sMean as never)
        .untyped();
    }) as FrameFn<S, DynamicSchema>;
  },
);

/**
 * Volatility / variance drag (`0.5 * vol^2`) and continuous-time geometric compound return (`meanReturn - 0.5 * vol^2`).
 */
export const volDrag: (opts: VolDragOptions) => VolDragResult = takes("qf.volDrag", 1, (opts: VolDragOptions): VolDragResult => {
  if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.volDrag() takes an options record.");
  const mu = asFloatExpr(opts.meanReturn, "meanReturn");
  const sigma = asFloatExpr(opts.vol, "vol");
  const drag = sigma.mul(sigma).mul(0.5) as unknown as QfFloatExpr;
  const geometricReturn = mu.sub(drag) as unknown as QfFloatExpr;
  return Object.freeze({ drag, geometricReturn });
});

/**
 * Continuous-time Kelly sizing (`fullKelly = (expectedReturn - riskFree) / vol^2`), fractional/capped position
 * size (`fraction`), and expected geometric log-wealth growth rate (`rf + f * (mu - rf) - 0.5 * f^2 * vol^2`).
 */
export const kellyFraction: (opts: KellyOptions) => KellyResult = takes(
  "qf.kellyFraction",
  1,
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

/** Namespace bundle mirroring `@chdf/chdf/packs/qf` named exports. */
export const qf: QfNamespace = Object.freeze({
  diff,
  grad,
  normPdf,
  normCdf,
  bsPrice,
  bsGreeks,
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
});
