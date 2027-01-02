import type {
  DynamicSchema,
  Expr,
  Frame,
  FrameFn,
  Schema,
  TBool,
} from "../../../spec/contracts.ts";
import type { FrameLike, SameFrame, SchemaOfFrame } from "../_types.ts";
import type {
  QfNumInput,
  QfFloatExpr,
  WithBsGreeksSchema,
  BsOptions,
  BsGreeksOptions,
  BsGreeks,
  WithBsGreeksOptions,
} from "./types.ts";
import { ident } from "../../classify.ts";
import { fail } from "../../errors.ts";
import { takes } from "../../takes.ts";
import { dualFrame, requireCol, requireColOrConst, requireFrame, requirePrefix } from "../_cols.ts";
import { INV_SQRT_2, asFloatExpr, nonAdditiveRole, withOptionalRoles } from "../_shared.ts";
import { lit, t, when } from "./helpers.ts";

// Black-Scholes-Merton normal PDF/CDF, European option pricing & analytical Greeks.

const INV_SQRT_2PI = 0.3989422804014327; // 1 / Math.sqrt(2 * Math.PI)

/** Standard normal PDF: `exp(-0.5 * x^2) / sqrt(2 * pi)` as a core Float64 `Expr`. */
export const normPdf: (x: QfNumInput) => QfFloatExpr = /* @__PURE__ */ takes("qf.normPdf", 1, (x: QfNumInput): QfFloatExpr => {
  const xf = asFloatExpr(x, "normPdf(x)");
  const expTerm = xf.mul(xf).mul(-0.5).exp();
  return expTerm.mul(INV_SQRT_2PI) as unknown as QfFloatExpr;
});

/** Standard normal CDF: `0.5 * erfc(-x / sqrt(2))` as a core Float64 `Expr`. */
export const normCdf: (x: QfNumInput) => QfFloatExpr = /* @__PURE__ */ takes("qf.normCdf", 1, (x: QfNumInput): QfFloatExpr => {
  const xf = asFloatExpr(x, "normCdf(x)");
  const erfcTerm = xf.mul(-INV_SQRT_2).erfc();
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

  const valid = S.gt(0).and(K.gt(0)).and(sigma.gt(0)).and(T.gt(0)).and(r.notNull()).and(q.notNull());

  const sqrtT = T.sqrt() as unknown as QfFloatExpr;
  const volSqrtT = sigma.mul(sqrtT) as unknown as QfFloatExpr;
  const logSK = S.div(K).ln() as unknown as QfFloatExpr;
  const halfVolSq = sigma.mul(sigma).mul(0.5) as unknown as QfFloatExpr;
  const d1 = logSK.add(r.sub(q).add(halfVolSq).mul(T)).div(volSqrtT) as unknown as QfFloatExpr;
  const d2 = d1.sub(volSqrtT) as unknown as QfFloatExpr;

  const discR = r.mul(T).neg().exp() as unknown as QfFloatExpr;
  const discQ = opts.dividend !== undefined ? (q.mul(T).neg().exp() as unknown as QfFloatExpr) : (lit(1, t.Float64) as unknown as QfFloatExpr);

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
    if (!kind || typeof kind !== "object" || typeof (kind as { eq?: unknown }).eq !== "function") {
      fail("E-TYPE", 'kind must be "call", "put", or a string expression.');
    }
    const isCall = (kind as unknown as { eq(v: string): Expr<TBool, boolean> }).eq("call");
    return when([[isCall, callExpr]], putExpr) as unknown as QfFloatExpr;
  };
  const guard = (ex: QfFloatExpr): QfFloatExpr => when([[valid, ex]], null) as unknown as QfFloatExpr;

  return { S, K, r, q, sigma, T, sqrtT, volSqrtT, d1, d2, discR, discQ, nd1, nd2, nNegD1, nNegD2, pdfD1, callPrice, putPrice, pick, guard };
}

/**
 * Black-Scholes-Merton European option price as a pure core Float64 `Expr` (§5.6, decision 0113).
 * Returns `NULL` when `spot <= 0`, `strike <= 0`, `vol <= 0`, or `time <= 0`.
 */
export const bsPrice: (opts: BsOptions) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.bsPrice",
  "1 spot strike rate vol time kind dividend",
  (opts: BsOptions): QfFloatExpr => {
    const p = bsParts(opts);
    return p.guard(p.pick(p.callPrice, p.putPrice));
  },
);

/**
 * Black-Scholes-Merton price and analytical 1st- and 2nd-order Greeks (`price`, `delta`, `gamma`, `vega`, `theta`, `rho`, `vanna`, `volga`, `charm`, `speed`).
 * Returns `NULL` when `spot <= 0`, `strike <= 0`, `vol <= 0`, or `time <= 0`.
 * Supports `convention: "math"` (default raw partial derivatives) or `"desk"` (vega/rho/vanna per +1%, volga per 1%^2, theta/charm per calendar day `/ 365`).
 */
export const bsGreeks: (opts: BsGreeksOptions) => BsGreeks = /* @__PURE__ */ takes(
  "qf.bsGreeks",
  "1 spot strike rate vol time kind dividend convention",
  (opts: BsGreeksOptions): BsGreeks => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.bsGreeks() takes an options record.");
    const convention = opts.convention ?? "math";
    if (convention !== "math" && convention !== "desk") {
      fail("E-TYPE", `qf.bsGreeks({ convention }) must be "math" or "desk", got ${JSON.stringify(convention)}.`);
    }
    const desk = convention === "desk";
    const p = bsParts(opts);
    const price = p.guard(p.pick(p.callPrice, p.putPrice));
    const callDelta = p.discQ.mul(p.nd1) as unknown as QfFloatExpr;
    const putDelta = p.discQ.mul(p.nd1.sub(1)) as unknown as QfFloatExpr;
    const delta = p.guard(p.pick(callDelta, putDelta));

    const gammaRaw = p.discQ.mul(p.pdfD1).div(p.S.mul(p.volSqrtT)) as unknown as QfFloatExpr;
    const vegaRaw = p.S.mul(p.discQ).mul(p.pdfD1).mul(p.sqrtT) as unknown as QfFloatExpr;

    const commonTheta = p.S.mul(p.discQ).mul(p.pdfD1).mul(p.sigma).div(p.sqrtT.mul(2)).neg() as unknown as QfFloatExpr;
    const callTheta = commonTheta
      .sub(p.r.mul(p.K).mul(p.discR).mul(p.nd2))
      .add(p.q.mul(p.S).mul(p.discQ).mul(p.nd1)) as unknown as QfFloatExpr;
    const putTheta = commonTheta
      .add(p.r.mul(p.K).mul(p.discR).mul(p.nNegD2))
      .sub(p.q.mul(p.S).mul(p.discQ).mul(p.nNegD1)) as unknown as QfFloatExpr;
    const thetaRaw = p.pick(callTheta, putTheta);

    const callRho = p.K.mul(p.T).mul(p.discR).mul(p.nd2) as unknown as QfFloatExpr;
    const putRho = p.K.mul(p.T).mul(p.discR).mul(p.nNegD2).neg() as unknown as QfFloatExpr;
    const rhoRaw = p.pick(callRho, putRho);

    // Higher-order Greeks (vanna, volga, charm, speed):
    const vannaRaw = p.discQ.mul(p.pdfD1).mul(p.d2).div(p.sigma).neg() as unknown as QfFloatExpr;
    const volgaRaw = vegaRaw.mul(p.d1).mul(p.d2).div(p.sigma) as unknown as QfFloatExpr;
    const charmCommon = p.discQ
      .mul(p.pdfD1)
      .mul(p.r.sub(p.q).mul(p.T).mul(2).sub(p.d2.mul(p.volSqrtT)))
      .div(p.T.mul(p.volSqrtT).mul(2)) as unknown as QfFloatExpr;
    const callCharm = p.q.mul(p.discQ).mul(p.nd1).sub(charmCommon) as unknown as QfFloatExpr;
    const putCharm = p.q.mul(p.discQ).mul(p.nNegD1).neg().sub(charmCommon) as unknown as QfFloatExpr;
    const charmRaw = p.pick(callCharm, putCharm);
    const speedRaw = gammaRaw.div(p.S).mul(p.d1.div(p.volSqrtT).add(1)).neg() as unknown as QfFloatExpr;

    const gamma = p.guard(gammaRaw);
    const vega = p.guard(desk ? (vegaRaw.mul(0.01) as unknown as QfFloatExpr) : vegaRaw);
    const theta = p.guard(desk ? (thetaRaw.div(365) as unknown as QfFloatExpr) : thetaRaw);
    const rho = p.guard(desk ? (rhoRaw.mul(0.01) as unknown as QfFloatExpr) : rhoRaw);
    const vanna = p.guard(desk ? (vannaRaw.mul(0.01) as unknown as QfFloatExpr) : vannaRaw);
    const volga = p.guard(desk ? (volgaRaw.mul(0.0001) as unknown as QfFloatExpr) : volgaRaw);
    const charm = p.guard(desk ? (charmRaw.div(365) as unknown as QfFloatExpr) : charmRaw);
    const speed = p.guard(speedRaw);

    return Object.freeze({ price, delta, gamma, vega, theta, rho, vanna, volga, charm, speed });
  },
);

/**
 * Staged Black-Scholes-Merton pricing & analytical Greeks `FrameFn`: materializes `sqrtT`, `discR`,
 * `discQ`, `d1`, `d2`, `pdfD1`, `nd1`, and `nd2` once per row in `.assign()` before computing all 10
 * Greeks (`<prefix>price`, `<prefix>delta`, `<prefix>gamma`, `<prefix>vega`, `<prefix>theta`, `<prefix>rho`,
 * `<prefix>vanna`, `<prefix>volga`, `<prefix>charm`, `<prefix>speed`) and dropping scratch columns.
 * Cuts transcendental calls per row from ~83 down to 6–7 while matching `bsGreeks()` to `<1e-12`,
 * returns `NULL` when `spot <= 0`, `strike <= 0`, `vol <= 0`, or `time <= 0`, and supports `convention: "math" | "desk"`.
 */
export const withBsGreeks: {
  <F extends FrameLike, const Prefix extends string = "">(
    frame: F,
    opts: WithBsGreeksOptions<Prefix>,
  ): SameFrame<F, WithBsGreeksSchema<SchemaOfFrame<F>, Prefix>>;
  <S extends Schema = DynamicSchema, const Prefix extends string = "">(
    opts: WithBsGreeksOptions<Prefix>,
  ): FrameFn<S, WithBsGreeksSchema<S, Prefix>>;
} = /* @__PURE__ */ dualFrame(
  "qf.withBsGreeks",
  "spot strike rate vol time kind dividend convention prefix",
  <
    S extends Schema = DynamicSchema,
    const Prefix extends string = "",
  >(opts: WithBsGreeksOptions<Prefix>): FrameFn<S, WithBsGreeksSchema<S, Prefix>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.withBsGreeks() takes an options record.");
    const convention = opts.convention ?? "math";
    if (convention !== "math" && convention !== "desk") {
      fail("E-TYPE", `qf.withBsGreeks({ convention }) must be "math" or "desk", got ${JSON.stringify(convention)}.`);
    }
    const desk = convention === "desk";
    const kindSpec = opts.kind ?? "call";
    const prefix = requirePrefix(opts.prefix, "qf.withBsGreeks");
    const outPrice = ident(`${prefix}price`);
    const outDelta = ident(`${prefix}delta`);
    const outGamma = ident(`${prefix}gamma`);
    const outVega = ident(`${prefix}vega`);
    const outTheta = ident(`${prefix}theta`);
    const outRho = ident(`${prefix}rho`);
    const outVanna = ident(`${prefix}vanna`);
    const outVolga = ident(`${prefix}volga`);
    const outCharm = ident(`${prefix}charm`);
    const outSpeed = ident(`${prefix}speed`);

    const colOf = (r: Readonly<Record<string, unknown>>, spec: string | number, label: string): QfFloatExpr =>
      asFloatExpr(typeof spec === "number" ? spec : (r[ident(spec)] as QfNumInput), label);
    const pick = (r: Readonly<Record<string, unknown>>, callEx: QfFloatExpr, putEx: QfFloatExpr): QfFloatExpr => {
      if (kindSpec === "call") return callEx;
      if (kindSpec === "put") return putEx;
      const isCall = (r[ident(kindSpec)] as unknown as { eq(v: string): Expr<TBool, boolean> }).eq("call");
      return when([[isCall, callEx]], putEx) as unknown as QfFloatExpr;
    };

    const sValid = "__qf_bs_ok";
    const sS = "__qf_bs_s";
    const sK = "__qf_bs_k";
    const sR = "__qf_bs_r";
    const sQ = "__qf_bs_q";
    const sSig = "__qf_bs_sig";
    const sT = "__qf_bs_t";
    const sSqrtT = "__qf_bs_st";
    const sDiscR = "__qf_bs_dr";
    const sDiscQ = "__qf_bs_dq";
    const sLogSK = "__qf_bs_lsk";
    const sVolSqrtT = "__qf_bs_vst";
    const sD1 = "__qf_bs_d1";
    const sD2 = "__qf_bs_d2";
    const sPdfD1 = "__qf_bs_pdf";
    const sNd1 = "__qf_bs_nd1";
    const sNd2 = "__qf_bs_nd2";

    return ((frame: Frame<S>) => {
      requireFrame(frame, "qf.withBsGreeks");
      requireColOrConst(frame, opts.spot, { numeric: true, caller: "qf.withBsGreeks", label: "spot" });
      requireColOrConst(frame, opts.strike, { numeric: true, caller: "qf.withBsGreeks", label: "strike" });
      requireColOrConst(frame, opts.rate, { numeric: true, caller: "qf.withBsGreeks", label: "rate" });
      requireColOrConst(frame, opts.vol, { numeric: true, caller: "qf.withBsGreeks", label: "vol" });
      requireColOrConst(frame, opts.time, { numeric: true, caller: "qf.withBsGreeks", label: "time" });
      if (opts.dividend !== undefined) requireColOrConst(frame, opts.dividend, { numeric: true, caller: "qf.withBsGreeks", label: "dividend" });
      if (kindSpec !== "call" && kindSpec !== "put") requireCol(frame, kindSpec, { caller: "qf.withBsGreeks", label: "kind" });

      const out = frame
        .untyped()
        .assign((r) => {
          const rec = r as unknown as Readonly<Record<string, unknown>>;
          const S = colOf(rec, opts.spot, "spot");
          const K = colOf(rec, opts.strike, "strike");
          const rate = colOf(rec, opts.rate, "rate");
          const q = opts.dividend !== undefined ? colOf(rec, opts.dividend, "dividend") : (lit(0, t.Float64) as unknown as QfFloatExpr);
          const sig = colOf(rec, opts.vol, "vol");
          const T = colOf(rec, opts.time, "time");
          const ok = S.gt(0).and(K.gt(0)).and(sig.gt(0)).and(T.gt(0)).and(rate.notNull()).and(q.notNull());
          const safeS = when([[S.gt(0), S]], lit(1, t.Float64)) as unknown as QfFloatExpr;
          const safeK = when([[K.gt(0), K]], lit(1, t.Float64)) as unknown as QfFloatExpr;
          const safeSig = when([[sig.gt(0), sig]], lit(1, t.Float64)) as unknown as QfFloatExpr;
          const safeT = when([[T.gt(0), T]], lit(1, t.Float64)) as unknown as QfFloatExpr;
          return {
            [sValid]: when([[ok, lit(1, t.Float64)]], lit(0, t.Float64)),
            [sS]: safeS,
            [sK]: safeK,
            [sR]: rate,
            [sQ]: q,
            [sSig]: safeSig,
            [sT]: safeT,
            [sSqrtT]: safeT.sqrt(),
            [sDiscR]: rate.mul(safeT).neg().exp(),
            [sDiscQ]: opts.dividend !== undefined ? q.mul(safeT).neg().exp() : lit(1, t.Float64),
            [sLogSK]: safeS.div(safeK).ln(),
          };
        })
        .assign((r) => {
          const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
          const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          return { [sVolSqrtT]: sig.mul(st) };
        })
        .assign((r) => {
          const rate = r[sR]!.cast(t.Float64) as unknown as QfFloatExpr;
          const q = r[sQ]!.cast(t.Float64) as unknown as QfFloatExpr;
          const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
          const T = r[sT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const lsk = r[sLogSK]!.cast(t.Float64) as unknown as QfFloatExpr;
          const vst = r[sVolSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          return { [sD1]: lsk.add(rate.sub(q).add(sig.mul(sig).mul(0.5)).mul(T)).div(vst) };
        })
        .assign((r) => {
          const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const vst = r[sVolSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          return { [sD2]: d1.sub(vst) };
        })
        .assign((r) => {
          const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
          return {
            [sPdfD1]: normPdf(d1),
            [sNd1]: normCdf(d1),
            [sNd2]: normCdf(d2),
          };
        })
        .assign((r) => {
          const rec = r as unknown as Readonly<Record<string, unknown>>;
          const ok = r[sValid]!.cast(t.Float64).gt(0.5);
          const guard = (ex: QfFloatExpr): QfFloatExpr => when([[ok, ex]], null) as unknown as QfFloatExpr;
          const S = r[sS]!.cast(t.Float64) as unknown as QfFloatExpr;
          const K = r[sK]!.cast(t.Float64) as unknown as QfFloatExpr;
          const rate = r[sR]!.cast(t.Float64) as unknown as QfFloatExpr;
          const q = r[sQ]!.cast(t.Float64) as unknown as QfFloatExpr;
          const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
          const T = r[sT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const st = r[sSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const dr = r[sDiscR]!.cast(t.Float64) as unknown as QfFloatExpr;
          const dq = r[sDiscQ]!.cast(t.Float64) as unknown as QfFloatExpr;
          const vst = r[sVolSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
          const pdf = r[sPdfD1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const nd1 = r[sNd1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const nd2 = r[sNd2]!.cast(t.Float64) as unknown as QfFloatExpr;
          const nNegD1 = lit(1, t.Float64).sub(nd1) as unknown as QfFloatExpr;
          const nNegD2 = lit(1, t.Float64).sub(nd2) as unknown as QfFloatExpr;

          const callPx = S.mul(dq).mul(nd1).sub(K.mul(dr).mul(nd2)) as unknown as QfFloatExpr;
          const putPx = K.mul(dr).mul(nNegD2).sub(S.mul(dq).mul(nNegD1)) as unknown as QfFloatExpr;
          const callDelta = dq.mul(nd1) as unknown as QfFloatExpr;
          const putDelta = dq.mul(nd1.sub(1)) as unknown as QfFloatExpr;
          const gamma = dq.mul(pdf).div(S.mul(vst)) as unknown as QfFloatExpr;
          const vegaRaw = S.mul(dq).mul(pdf).mul(st) as unknown as QfFloatExpr;

          const commonTheta = S.mul(dq).mul(pdf).mul(sig).div(st.mul(2)).neg() as unknown as QfFloatExpr;
          const callTheta = commonTheta.sub(rate.mul(K).mul(dr).mul(nd2)).add(q.mul(S).mul(dq).mul(nd1)) as unknown as QfFloatExpr;
          const putTheta = commonTheta.add(rate.mul(K).mul(dr).mul(nNegD2)).sub(q.mul(S).mul(dq).mul(nNegD1)) as unknown as QfFloatExpr;
          const thetaRaw = pick(rec, callTheta, putTheta);

          const callRho = K.mul(T).mul(dr).mul(nd2) as unknown as QfFloatExpr;
          const putRho = K.mul(T).mul(dr).mul(nNegD2).neg() as unknown as QfFloatExpr;
          const rhoRaw = pick(rec, callRho, putRho);

          const vannaRaw = dq.mul(pdf).mul(d2).div(sig).neg() as unknown as QfFloatExpr;
          const charmCommon = dq
            .mul(pdf)
            .mul(rate.sub(q).mul(T).mul(2).sub(d2.mul(vst)))
            .div(T.mul(vst).mul(2)) as unknown as QfFloatExpr;
          const callCharm = q.mul(dq).mul(nd1).sub(charmCommon) as unknown as QfFloatExpr;
          const putCharm = q.mul(dq).mul(nNegD1).neg().sub(charmCommon) as unknown as QfFloatExpr;
          const charmRaw = pick(rec, callCharm, putCharm);

          return {
            [outPrice]: guard(pick(rec, callPx, putPx)),
            [outDelta]: guard(pick(rec, callDelta, putDelta)),
            [outGamma]: guard(gamma),
            [outVega]: guard(desk ? (vegaRaw.mul(0.01) as unknown as QfFloatExpr) : vegaRaw),
            [outTheta]: guard(desk ? (thetaRaw.div(365) as unknown as QfFloatExpr) : thetaRaw),
            [outRho]: guard(desk ? (rhoRaw.mul(0.01) as unknown as QfFloatExpr) : rhoRaw),
            [outVanna]: guard(desk ? (vannaRaw.mul(0.01) as unknown as QfFloatExpr) : vannaRaw),
            [outCharm]: guard(desk ? (charmRaw.div(365) as unknown as QfFloatExpr) : charmRaw),
          };
        })
        .assign((r) => {
          const ok = r[sValid]!.cast(t.Float64).gt(0.5);
          const S = r[sS]!.cast(t.Float64) as unknown as QfFloatExpr;
          const sig = r[sSig]!.cast(t.Float64) as unknown as QfFloatExpr;
          const vst = r[sVolSqrtT]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d1 = r[sD1]!.cast(t.Float64) as unknown as QfFloatExpr;
          const d2 = r[sD2]!.cast(t.Float64) as unknown as QfFloatExpr;
          const gamma = r[outGamma]!.cast(t.Float64) as unknown as QfFloatExpr;
          const vega = r[outVega]!.cast(t.Float64) as unknown as QfFloatExpr;
          // Note: when desk=true, `outVega` is already scaled by 0.01, so multiplying by an extra 0.01 gives 0.0001 total for volga.
          const volgaBase = vega.mul(d1).mul(d2).div(sig) as unknown as QfFloatExpr;
          const volga = desk ? (volgaBase.mul(0.01) as unknown as QfFloatExpr) : volgaBase;
          const speed = gamma.div(S).mul(d1.div(vst).add(1)).neg() as unknown as QfFloatExpr;
          return {
            [outVolga]: when([[ok, volga]], null),
            [outSpeed]: when([[ok, speed]], null),
          };
        })
        .drop(sValid, sS, sK, sR, sQ, sSig, sT, sSqrtT, sDiscR, sDiscQ, sLogSK, sVolSqrtT, sD1, sD2, sPdfD1, sNd1, sNd2);

      return withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze([outPrice, nonAdditiveRole("Per-contract option price cannot be summed without position weighting.")] as const),
          Object.freeze([outDelta, nonAdditiveRole("Per-contract option delta cannot be summed without position weighting.")] as const),
          Object.freeze([outGamma, nonAdditiveRole("Per-contract option gamma cannot be summed without position weighting.")] as const),
          Object.freeze([outVega, nonAdditiveRole("Per-contract option vega cannot be summed without position weighting.")] as const),
          Object.freeze([outTheta, nonAdditiveRole("Per-contract option theta cannot be summed without position weighting.")] as const),
          Object.freeze([outRho, nonAdditiveRole("Per-contract option rho cannot be summed without position weighting.")] as const),
          Object.freeze([outVanna, nonAdditiveRole("Per-contract option vanna cannot be summed without position weighting.")] as const),
          Object.freeze([outVolga, nonAdditiveRole("Per-contract option volga cannot be summed without position weighting.")] as const),
          Object.freeze([outCharm, nonAdditiveRole("Per-contract option charm cannot be summed without position weighting.")] as const),
          Object.freeze([outSpeed, nonAdditiveRole("Per-contract option speed cannot be summed without position weighting.")] as const),
        ]),
      }).typed<WithBsGreeksSchema<S, Prefix>>();
    }) as FrameFn<S, WithBsGreeksSchema<S, Prefix>>;
  },
);
