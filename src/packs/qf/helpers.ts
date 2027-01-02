import type {
  Agg,
  AnyFrame,
  DynamicSchema,
  Frame,
  FrameFn,
  OrderSpec,
  Schema,
  TFloat,
  TypeSpecs,
} from "../../../spec/contracts.ts";
import type * as C from "../../../spec/contracts.ts";
import type {
  QfNumInput,
  QfFloatExpr,
} from "./types.ts";
import { ident } from "../../classify.ts";
import { fail } from "../../errors.ts";
import { ascSpec, count as countImpl, literal, when as whenImpl } from "../../expr.ts";
import { t as tImpl } from "../../types.ts";
import { requireColOrConst, requireFrame } from "../_cols.ts";
import { asFloatExpr, safeRoles } from "../_shared.ts";

// Internal shared utilities and staged bond Newton-Raphson helper for `@chdf/chdf/packs/qf`.

export const t = tImpl as unknown as TypeSpecs;
export const count = countImpl as unknown as typeof C.count;
export const lit = literal as unknown as typeof C.lit;
export const when = whenImpl as unknown as typeof C.when;
export const asc = ascSpec as unknown as typeof C.asc;

export function clampExpr(x: QfFloatExpr, minVal?: QfNumInput, maxVal?: QfNumInput): QfFloatExpr {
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

export function colOrConst(r: Readonly<Record<string, unknown>>, spec: string | number, label: string): QfFloatExpr {
  return asFloatExpr(typeof spec === "number" ? spec : (r[ident(spec)] as QfNumInput), label);
}

export function orderTimeCol(
  orderBy: OrderSpec | undefined,
  on: string | undefined,
  label: string,
  frame?: AnyFrame,
): string {
  if (on !== undefined) return ident(on);
  if (orderBy !== undefined) {
    const first = Array.isArray(orderBy) ? orderBy[0] : orderBy;
    if (typeof first === "string") return ident(first);
    if (first && typeof first === "object" && "by" in first && typeof (first as { by: unknown }).by === "string") {
      return ident((first as { by: string }).by);
    }
  }
  if (frame !== undefined) {
    const r = safeRoles(frame);
    if (r?.roles.eventTime !== undefined) return r.roles.eventTime;
  }
  return fail("E-TYPE", `${label} requires \`on\`, a column-named \`orderBy\`, or an annotated \`eventTime\` role to identify the cross-sectional time column.`);
}

/** Pure core Agg guard: returns `expr` when `cond` is true and the result is finite, or SQL `NULL` (never `±Inf`/`NaN`) otherwise. */
export function aggGuard(cond: unknown, expr: unknown): Agg<TFloat, true> {
  return (when(cond as C.Agg<C.TBool, boolean>, expr as C.Agg<TFloat, boolean>, null) as unknown as Agg<TFloat, true>).finiteOrNull();
}

/** Reject conflicting `{ window, rows }` passed simultaneously to rolling `qf` transforms (L-11). */
export function rejectWindowAndRows(
  opts: { readonly window?: unknown; readonly rows?: unknown },
  caller: string,
): void {
  if (opts.window !== undefined && opts.rows !== undefined) {
    fail("E-TYPE", `${caller}() accepts at most one of \`window\` or \`rows\`, not both.`);
  }
}

export interface FixedBondSolveConfig {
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
export function solveFixedBondYield<S extends Schema = DynamicSchema, Out extends Schema = DynamicSchema>(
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

    cur = cur.assign((r) => {
      const rec = r as unknown as Readonly<Record<string, unknown>>;
      const P = colOrConst(rec, cfg.price, "price");
      const c = colOrConst(rec, cfg.couponRate, "couponRate");
      const T = colOrConst(rec, cfg.maturity, "maturity");
      const F = cfg.face !== undefined ? colOrConst(rec, cfg.face, "face") : (lit(100, t.Float64) as unknown as QfFloatExpr);
      const m = cfg.frequency !== undefined ? colOrConst(rec, cfg.frequency, "frequency") : (lit(2, t.Float64) as unknown as QfFloatExpr);
      const z0 = hasZ0 ? colOrConst(rec, cfg.zeroRate!, "zeroRate") : (lit(0, t.Float64) as unknown as QfFloatExpr);
      const z0Clean = hasZ0 ? (z0.finiteOrNull() as unknown as QfFloatExpr) : z0;
      const safeZ0 = hasZ0 ? (when([[z0Clean.notNull(), z0Clean]], lit(0, t.Float64)) as unknown as QfFloatExpr) : z0;
      const safeT = when([[T.gt(0).and(T.isFinite()), T]], lit(1, t.Float64)) as unknown as QfFloatExpr;
      const safeF = faceConst !== undefined ? (lit(faceConst > 0 ? faceConst : 100, t.Float64) as unknown as QfFloatExpr) : (when([[F.gt(0).and(F.isFinite()), F]], lit(100, t.Float64)) as unknown as QfFloatExpr);
      const safeM = freqConst !== undefined ? (lit(freqConst > 0 ? freqConst : 2, t.Float64) as unknown as QfFloatExpr) : (when([[m.gt(0).and(m.isFinite()), m]], lit(2, t.Float64)) as unknown as QfFloatExpr);
      const safeP = when([[P.notNull().and(P.isFinite()), P]], lit(100, t.Float64)) as unknown as QfFloatExpr;
      const safeC = when([[c.notNull().and(c.isFinite()), c]], lit(0, t.Float64)) as unknown as QfFloatExpr;
      const N = safeM.mul(safeT) as unknown as QfFloatExpr;
      const C = safeC.mul(safeF).div(safeM) as unknown as QfFloatExpr;
      const avgPx = safeF.add(safeP).mul(0.5) as unknown as QfFloatExpr;
      const ytmApprox = safeC.mul(safeF).add(safeF.sub(safeP).div(safeT)).div(avgPx) as unknown as QfFloatExpr;
      const rawInitR =
        initRConst !== undefined
          ? (lit(initRConst, t.Float64) as unknown as QfFloatExpr)
          : cfg.initial !== undefined
            ? (hasZ0 ? safeZ0.add(asFloatExpr(cfg.initial, "initial")).div(safeM) : asFloatExpr(cfg.initial, "initial").div(safeM)) as unknown as QfFloatExpr
            : (when([[T.gt(0).and(avgPx.gt(0)), ytmApprox]], hasZ0 ? safeZ0.add(0.01) : safeC).div(safeM) as unknown as QfFloatExpr);
      let okPred = T.gt(0)
        .and(T.isFinite())
        .and(F.gt(0))
        .and(F.isFinite())
        .and(m.gt(0))
        .and(m.isFinite())
        .and(P.notNull())
        .and(P.isFinite())
        .and(c.notNull())
        .and(c.isFinite());
      if (hasZ0) okPred = okPred.and(z0Clean.notNull());
      const okNum = when([[okPred.fillNull(false), lit(1, t.Float64)]], lit(0, t.Float64));
      return {
        ...(faceConst === undefined ? { [sF]: safeF } : {}),
        ...(freqConst === undefined ? { [sM]: safeM } : {}),
        [sN]: N,
        [sC]: C,
        [sOk]: okNum,
        [sZeroP]: safeF.mul(safeC.mul(safeT).add(1)).sub(safeP),
        [sZeroDp]: N.mul(C.mul(N.add(1).mul(0.5)).add(safeF)).neg(),
        ...(priceColName === undefined ? { [sMkt]: safeP } : {}),
        ...(hasZ0 && z0Const === undefined ? { [sZ0]: safeZ0 } : {}),
        ...(!constBounds ? { [sLo]: (hasZ0 ? safeZ0.add(cfg.min) : lit(cfg.min, t.Float64)).div(safeM), [sHi]: (hasZ0 ? safeZ0.add(cfg.max) : lit(cfg.max, t.Float64)).div(safeM) } : {}),
        [sX]: rawInitR,
      };
    });

    if (initRConst === undefined) {
      cur = cur.assign((r) => {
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
      });
    }

    const evalD = (c: Frame<DynamicSchema>): Frame<DynamicSchema> =>
      c.assign((r) => {
        const rec = r as unknown as Readonly<Record<string, unknown>>;
        const perR = fCol(rec, sX);
        const N = fCol(rec, sN);
        const v = perR.add(1) as unknown as QfFloatExpr;
        const safeV = when([[v.gt(1e-12), v]], lit(1, t.Float64)) as unknown as QfFloatExpr;
        return {
          [sD]: safeV.pow(N.neg()),
        };
      });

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
        });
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
      .assign((r) => {
        const rec = r as unknown as Readonly<Record<string, unknown>>;
        const y = fCol(rec, sX).mul(getM(rec)) as unknown as QfFloatExpr;
        const outVal = hasZ0
          ? (z0Const !== undefined ? y.sub(z0Const) : y.sub(fCol(rec, sZ0))) as unknown as QfFloatExpr
          : y;
        const residual = fCol(rec, sFx);
        const ok = fCol(rec, sOk).gt(0.5).fillNull(false);
        const conv = ok.and(residual.isFinite()).and(residual.abs().le(cfg.tolerance)).fillNull(false);
        return {
          [outName]: cfg.nullOnNonConverged ? when([[conv, outVal]], null) : when([[ok, outVal]], null),
          [residualName]: when([[ok, residual]], null),
          [convergedName]: conv,
        };
      });

    const dropCols = [sN, sC, sOk, sZeroP, sZeroDp, sX, sD, sFx, sDfx];
    if (faceConst === undefined) dropCols.push(sF);
    if (freqConst === undefined) dropCols.push(sM);
    if (priceColName === undefined) dropCols.push(sMkt);
    if (hasZ0 && z0Const === undefined) dropCols.push(sZ0);
    if (!constBounds) dropCols.push(sLo, sHi);
    return cur.drop(...dropCols).typed<Out>();
  }) as FrameFn<S, Out>;
}
