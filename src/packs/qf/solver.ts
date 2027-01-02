import type {
  DynamicSchema,
  Expr,
  Frame,
  FrameFn,
  RowOf,
  Schema,
  TBool,
} from "../../../spec/contracts.ts";
import type { FrameLike, SameFrame, SchemaOfFrame } from "../_types.ts";
import type {
  QfNumInput,
  QfFloatExpr,
  SolveRootSchema,
  ImpliedVolSchema,
  SolveRootOptions,
  ImpliedVolOptions,
} from "./types.ts";
import { ident } from "../../classify.ts";
import { fail } from "../../errors.ts";
import { dualFrame, requireCol, requireColOrConst, requireFrame } from "../_cols.ts";
import { asFloatExpr, nonAdditiveRole, withOptionalRoles } from "../_shared.ts";
import { normCdf, normPdf } from "./bs.ts";
import { diff } from "./diff.ts";
import { clampExpr, lit, t, when } from "./helpers.ts";

// Linear-AST Newton-Raphson root solver & implied volatility (§5.6).

/**
 * Unrolled safeguarded Newton-Raphson root solver as a `FrameFn` returning structured diagnostics
 * (`<as>`, `<as>_residual`, `<as>_converged`, §5.6).
 *
 * Uses chained `.assign()` stages over an internal column so AST size stays strictly linear O(iterations)
 * (L13). When `df` is omitted, `f(r, x)` is differentiated symbolically with `qf.diff()`.
 */
export const solveRoot: {
  <F extends FrameLike, const As extends string = "">(
    frame: F,
    opts: SolveRootOptions<SchemaOfFrame<F>, As>,
  ): SameFrame<F, SolveRootSchema<SchemaOfFrame<F>, As>>;
  <S extends Schema = DynamicSchema, const As extends string = "">(
    opts: SolveRootOptions<S, As>,
  ): FrameFn<S, SolveRootSchema<S, As>>;
} = /* @__PURE__ */ dualFrame(
  "qf.solveRoot",
  "as f df initial target iterations tolerance min max nullOnNonConverged",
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

      cur = cur.assign((r) => {
        const rs = r as unknown as RowOf<S>;
        const initRaw = typeof opts.initial === "function" ? opts.initial(rs) : opts.initial;
        const initEx = clampExpr(asFloatExpr(initRaw, "initial"), opts.min, opts.max);
        return { [scratchX]: initEx };
      });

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
          // Stage B: compute safeguarded Newton candidate once, then clamp/freeze in Stage C.
          .assign((r) => {
            const x = r[scratchX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const fx = r[scratchFx]!.cast(t.Float64) as unknown as QfFloatExpr;
            const dfx = r[scratchDfx]!.cast(t.Float64) as unknown as QfFloatExpr;
            const step = when([[dfx.abs().gt(minDeriv), x.sub(fx.div(dfx))]], x) as unknown as QfFloatExpr;
            return { [scratchStep]: step };
          })
          .assign((r) => {
            const x = r[scratchX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const fx = r[scratchFx]!.cast(t.Float64) as unknown as QfFloatExpr;
            const step = r[scratchStep]!.cast(t.Float64) as unknown as QfFloatExpr;
            const nextX = when([[fx.abs().le(tolerance), x]], clampExpr(step, opts.min, opts.max)) as unknown as QfFloatExpr;
            return { [scratchX]: nextX };
          });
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
        .assign((r) => {
          const x = r[scratchX]!.cast(t.Float64) as unknown as QfFloatExpr;
          const residual = r[scratchFx]!.cast(t.Float64) as unknown as QfFloatExpr;
          const conv = residual.abs().le(tolerance).fillNull(false);
          return {
            [outName]: nullOnNonConverged ? when([[conv, x]], null) : x,
            [residualName]: residual,
            [convergedName]: conv,
          };
        });

      return cur.drop(scratchX, scratchFx, scratchDfx, scratchStep).typed<SolveRootSchema<S, As>>();
    }) as FrameFn<S, SolveRootSchema<S, As>>;
  },
);

/**
 * Solve Black-Scholes implied volatility per row via safeguarded Newton-Raphson with analytical Vega,
 * precomputing loop-invariant discount and moneyness terms once so SQL stays compact and strictly O(iterations).
 * Returns structured diagnostics (`<as>`, `<as>_residual`, `<as>_converged`; default `as: "iv"`).
 */
export const impliedVol: {
  <F extends FrameLike, const As extends string = "iv">(
    frame: F,
    opts: ImpliedVolOptions<As>,
  ): SameFrame<F, ImpliedVolSchema<SchemaOfFrame<F>, As>>;
  <S extends Schema = DynamicSchema, const As extends string = "iv">(
    opts: ImpliedVolOptions<As>,
  ): FrameFn<S, ImpliedVolSchema<S, As>>;
} = /* @__PURE__ */ dualFrame(
  "qf.impliedVol",
  "price spot strike rate time kind dividend as initial min max iterations tolerance nullOnNonConverged",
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

    const sValid = "__qf_iv_ok";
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

      // Precompute loop-invariant Black-Scholes terms once per row with compact per-operand domain guards.
      cur = cur.assign((r) => {
        const rec = r as unknown as Readonly<Record<string, unknown>>;
        const S = colOf(rec, opts.spot, "spot");
        const K = colOf(rec, opts.strike, "strike");
        const rate = colOf(rec, opts.rate, "rate");
        const div = opts.dividend !== undefined ? colOf(rec, opts.dividend, "dividend") : (lit(0, t.Float64) as unknown as QfFloatExpr);
        const T = colOf(rec, opts.time, "time");
        const mkt = colOf(rec, opts.price, "price");
        let validPred = S.gt(0)
          .and(S.isFinite())
          .and(K.gt(0))
          .and(K.isFinite())
          .and(T.gt(0))
          .and(T.isFinite())
          .and(mkt.gt(0))
          .and(mkt.isFinite())
          .and(rate.isFinite());
        if (opts.dividend !== undefined) validPred = validPred.and(div.isFinite());
        const safeS = when([[S.gt(0), S]], lit(1, t.Float64)) as unknown as QfFloatExpr;
        const safeK = when([[K.gt(0), K]], lit(1, t.Float64)) as unknown as QfFloatExpr;
        const safeT = when([[T.gt(0), T]], lit(1, t.Float64)) as unknown as QfFloatExpr;
        const safeR = when([[rate.isFinite(), rate]], lit(0, t.Float64)) as unknown as QfFloatExpr;
        const safeDiv = opts.dividend !== undefined
          ? (when([[div.isFinite(), div]], lit(0, t.Float64)) as unknown as QfFloatExpr)
          : (lit(0, t.Float64) as unknown as QfFloatExpr);
        const safeMkt = when([[mkt.gt(0), mkt]], lit(1, t.Float64)) as unknown as QfFloatExpr;
        const discR = safeR.mul(safeT).neg().exp() as unknown as QfFloatExpr;
        const discQ = opts.dividend !== undefined ? (safeDiv.mul(safeT).neg().exp() as unknown as QfFloatExpr) : (lit(1, t.Float64) as unknown as QfFloatExpr);
        return {
          [sValid]: when([[validPred.fillNull(false), lit(1, t.Float64)]], lit(0, t.Float64)),
          [sSDq]: safeS.mul(discQ),
          [sKDr]: safeK.mul(discR),
          [sSqrtT]: safeT.sqrt(),
          [sLogDrift]: safeS.div(safeK).ln().add(safeR.sub(safeDiv).mul(safeT)),
          [sHalfT]: safeT.mul(0.5),
          [sMkt]: safeMkt,
          [sX]: clampExpr(asFloatExpr(initVol, "initial"), minVol, maxVol),
        };
      });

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
          .assign((r) => {
            const x = r[sX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
            const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
            return { [sD2]: d1.sub(x.mul(st)) };
          });

      for (let i = 0; i < iterations; i++) {
        cur = evalD1D2(cur)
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
          .assign((r) => {
            const x = r[sX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const fx = r[sFx]!.cast(t.Float64) as unknown as QfFloatExpr;
            const vega = r[sVega]!.cast(t.Float64) as unknown as QfFloatExpr;
            return { [sStep]: when([[vega.abs().gt(minDeriv), x.sub(fx.div(vega))]], x) };
          })
          .assign((r) => {
            const x = r[sX]!.cast(t.Float64) as unknown as QfFloatExpr;
            const fx = r[sFx]!.cast(t.Float64) as unknown as QfFloatExpr;
            const step = r[sStep]!.cast(t.Float64) as unknown as QfFloatExpr;
            return { [sX]: when([[fx.abs().le(tolerance), x]], clampExpr(step, minVol, maxVol)) };
          });
      }

      const out = evalD1D2(cur)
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
        .assign((r) => {
          const ok = r[sValid]!.cast(t.Float64).gt(0.5).fillNull(false);
          const x = r[sX]!.cast(t.Float64) as unknown as QfFloatExpr;
          const residual = r[sFx]!.cast(t.Float64) as unknown as QfFloatExpr;
          const conv = ok.and(residual.isFinite()).and(residual.abs().le(tolerance)).fillNull(false);
          const nullF64 = lit(null, t.Nullable(t.Float64));
          const maskOk = when([[ok, lit(0, t.Float64)]], nullF64);
          const maskConv = when([[conv, lit(0, t.Float64)]], nullF64);
          return {
            [outName]: nullOnNonConverged ? x.add(maskConv) : x.add(maskOk),
            [residualName]: residual.add(maskOk),
            [convergedName]: conv,
          };
        })
        .drop(sValid, sX, sSDq, sKDr, sSqrtT, sLogDrift, sHalfT, sMkt, sD1, sD2, sFx, sVega, sStep);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([outName, nonAdditiveRole("Implied volatility cannot be summed or naively averaged.")] as const),
        ]),
      }).typed<ImpliedVolSchema<S, As>>();
    }) as FrameFn<S, ImpliedVolSchema<S, As>>;
  },
);
