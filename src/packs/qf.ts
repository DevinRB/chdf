// Quantitative finance pack (`@chdf/chdf/packs/qf`, §3.2, §5.6; #49, decision 0113).
//
// Pure functions expanding eagerly to core chdf Expr, Agg, and Frame nodes:
// - Symbolic differentiation (`diff`, `grad`) over core numeric Expr ASTs with constant folding
// - Black-Scholes-Merton normal PDF/CDF, European option pricing, and analytical Greeks (`normPdf`, `normCdf`, `bsPrice`, `bsGreeks`)
// - Linear-AST Newton-Raphson root solver & Black-Scholes implied volatility with structured diagnostics (`solveRoot`, `impliedVol`)
// - Causal microstructure & portfolio transforms (`executionVsMid`, `drawdown`, `realizedVol`, `sharpe`)
//
// Zero runtime dependencies, zero prototype patching, zero custom IR nodes.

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
  readonly as?: As;
}

export interface SharpeOptions {
  readonly returns: QfNumInput;
  readonly riskFree?: number;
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
  readonly solveRoot: typeof solveRoot;
  readonly impliedVol: typeof impliedVol;
  readonly executionVsMid: typeof executionVsMid;
  readonly drawdown: typeof drawdown;
  readonly realizedVol: typeof realizedVol;
  readonly sharpe: typeof sharpe;
}

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
const INV_SQRT_2 = 1 / Math.SQRT2;
const TWO_OVER_SQRT_PI = 2 / Math.sqrt(Math.PI);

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

/** Black-Scholes-Merton price and analytical Greeks (`price`, `delta`, `gamma`, `vega`, `theta`, `rho`) as core Float64 `Expr`s. */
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

  return Object.freeze({ price, delta, gamma, vega, theta, rho });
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
    const scale = Math.sqrt(annualize);
    const byList = opts.by === undefined ? undefined : Array.isArray(opts.by) ? opts.by.map(ident) : [ident(opts.by as string)];
    const orderSpec = opts.orderBy ?? (opts.on ? [asc(ident(opts.on as string))] : undefined);
    const scratchRet = "__qf_log_ret";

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
      return u
        .assign((r) => {
          const px = r[priceCol]!.cast(t.Float64);
          const prev = px.shift(1, shiftOpts);
          const retExpr =
            method === "simple"
              ? when([[prev.notNull().and(prev.gt(0)), px.sub(prev).div(prev)]], null)
              : when([[prev.notNull().and(prev.gt(0)).and(px.gt(0)), callFloat("log", px.div(prev))]], null);
          return { [scratchRet]: retExpr };
        })
        .untyped()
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
});
