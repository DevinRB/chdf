import type {
  DynamicSchema,
  Expr,
  Frame,
  FrameFn,
  Schema,
  TArray,
  TFloat,
  TInt,
} from "../../../spec/contracts.ts";
import type {
  QfFloatExpr,
  ZSpreadSchema,
  CreditTriangleOptions,
  CreditTriangleResult,
  CdsBasisOptions,
  DtsOptions,
  ZSpreadBondOptions,
  ZSpreadOptions,
  MertonCreditOptions,
  MertonCreditResult,
} from "./types.ts";
import { ident } from "../../classify.ts";
import { fail } from "../../errors.ts";
import { given, takes } from "../../takes.ts";
import { requireColOrConst, requireFrame } from "../_cols.ts";
import { asFloatExpr, nonAdditiveRole, withOptionalRoles } from "../_shared.ts";
import { normCdf } from "./bs.ts";
import { clampExpr, colOrConst, lit, solveFixedBondYield, t, when } from "./helpers.ts";

// Credit Risk (spec/financial-packs.md §3.2, decision 0124).

/**
 * Credit triangle approximation from spread `s`, recovery rate `R` (default `0.4`), and horizon `T` (default `1`):
 * `lgd = 1 - R`, `hazardRate = s / (1 - R)`, `survivalProb = exp(-hazardRate * T)`,
 * `riskNeutralPd = 1 - survivalProb` (with backward-compatible alias `defaultProb` pointing to the same risk-neutral PD).
 * Returns `NULL` when `recovery < 0 || recovery >= 1 || spread < 0 || horizon < 0`.
 */
export const creditTriangle: (opts: CreditTriangleOptions) => CreditTriangleResult = /* @__PURE__ */ takes(
  "qf.creditTriangle",
  "1 spread recovery horizon",
  (opts: CreditTriangleOptions): CreditTriangleResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.creditTriangle() takes an options record.");
    const s = asFloatExpr(opts.spread, "spread");
    const R = opts.recovery !== undefined ? asFloatExpr(opts.recovery, "recovery") : (lit(0.4, t.Float64) as unknown as QfFloatExpr);
    const T = opts.horizon !== undefined ? asFloatExpr(opts.horizon, "horizon") : (lit(1, t.Float64) as unknown as QfFloatExpr);

    const valid = R.ge(0).and(R.lt(1)).and(s.ge(0)).and(T.ge(0));
    const lgdInner = lit(1, t.Float64).sub(R) as unknown as QfFloatExpr;
    const safeLgd = when([[lgdInner.gt(0), lgdInner]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const lambdaInner = s.div(safeLgd) as unknown as QfFloatExpr;
    const survInner = lambdaInner.mul(T).neg().exp() as unknown as QfFloatExpr;

    const lgd = when([[valid, lgdInner]], null) as unknown as QfFloatExpr;
    const hazardRate = when([[valid, lambdaInner]], null) as unknown as QfFloatExpr;
    const survivalProb = when([[valid, survInner]], null) as unknown as QfFloatExpr;
    const riskNeutralPd = when([[valid, lit(1, t.Float64).sub(survInner)]], null) as unknown as QfFloatExpr;
    return Object.freeze({ lgd, hazardRate, survivalProb, riskNeutralPd, defaultProb: riskNeutralPd });
  },
);

/** Cash-bond vs. CDS basis: `cdsSpread - bondSpread`. */
export const cdsBasis: (opts: CdsBasisOptions) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.cdsBasis",
  "1 cdsSpread bondSpread",
  (opts: CdsBasisOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.cdsBasis() takes an options record.");
    return asFloatExpr(opts.cdsSpread, "cdsSpread").sub(asFloatExpr(opts.bondSpread, "bondSpread")) as unknown as QfFloatExpr;
  },
);

/** Ben Dor et al. (2007) Duration Times Spread: `spreadDuration * spread`. */
export const dts: (opts: DtsOptions) => QfFloatExpr = /* @__PURE__ */ takes(
  "qf.dts",
  "1 spreadDuration spread",
  (opts: DtsOptions): QfFloatExpr => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.dts() takes an options record.");
    return asFloatExpr(opts.spreadDuration, "spreadDuration").mul(asFloatExpr(opts.spread, "spread")) as unknown as QfFloatExpr;
  },
);

type QfIntArrExpr = Expr<TArray<TInt, false>, false>;
type QfFloatArrExpr = Expr<TArray<TFloat, boolean>, false>;
const asIntArr = (col: unknown): QfIntArrExpr => col as QfIntArrExpr;
const asFloatArr = (col: unknown): QfFloatArrExpr => col as QfFloatArrExpr;

/**
 * Solve constant Z-spread `z` added to a zero rate (for a fixed-coupon bond) or an explicit cash-flow schedule
 * via staged safeguarded Newton-Raphson, emitting `<as>`, `<as>_residual`, and `<as>_converged`
 * (default `as: "z_spread"`, `iterations: 8`, `nullOnNonConverged: true`).
 *
 * Cash-flow schedules lower via precomputed loop-invariant arrays and `arr.map`/`arr.at`/`arr.sum`,
 * keeping AST and SQL size strictly O(iterations) independent of cash-flow count (decision 0128).
 */
export const zSpread: <
  S extends Schema = DynamicSchema,
  const As extends string = "z_spread",
>(
  opts: ZSpreadOptions<As>,
) => FrameFn<S, ZSpreadSchema<S, As>> = /* @__PURE__ */ takes(
  "qf.zSpread",
  "1 price as initial min max iterations tolerance nullOnNonConverged couponRate maturity zeroRate face frequency cashFlows compounding",
  <
    S extends Schema = DynamicSchema,
    const As extends string = "z_spread",
  >(opts: ZSpreadOptions<As>): FrameFn<S, ZSpreadSchema<S, As>> => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.zSpread() takes an options record.");
    const minSpread = opts.min ?? -0.5;
    const maxSpread = opts.max ?? 5.0;
    const iterations = opts.iterations ?? 8;
    const tolerance = opts.tolerance ?? 1e-8;
    const asName = opts.as ?? "z_spread";
    const nullOnNonConverged = opts.nullOnNonConverged ?? true;

    if ("cashFlows" in opts && opts.cashFlows !== undefined) {
      const flows = opts.cashFlows;
      if (!Array.isArray(flows) || flows.length === 0) {
        fail("E-TYPE", "qf.zSpread({ cashFlows }) requires a non-empty array of { time, cashFlow, zeroRate } entries.");
      }
      if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 16) {
        fail("E-TYPE", `qf.zSpread({ iterations }) must be an integer between 1 and 16, got ${String(iterations)}.`);
      }
      if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance <= 0) {
        fail("E-TYPE", `qf.zSpread({ tolerance }) must be a positive finite number, got ${String(tolerance)}.`);
      }
      if (typeof nullOnNonConverged !== "boolean") {
        fail("E-TYPE", `qf.zSpread({ nullOnNonConverged }) must be a boolean, got ${typeof nullOnNonConverged}.`);
      }
      const compounding = opts.compounding ?? "continuous";
      if (compounding !== "continuous" && compounding !== "periodic") {
        fail("E-TYPE", `qf.zSpread({ compounding }) must be "continuous" or "periodic", got ${JSON.stringify(compounding)}.`);
      }
      const freq = opts.frequency ?? 2;
      if (typeof freq !== "number" || !Number.isFinite(freq) || freq <= 0) {
        fail("E-TYPE", `qf.zSpread({ frequency }) must be a positive finite number, got ${String(freq)}.`);
      }
      const initSpread = opts.initial ?? 0.01;
      const minDeriv = 1e-12;
      const outName = ident(asName);
      const residualName = `${outName}_residual`;
      const convergedName = `${outName}_converged`;

      for (let i = 0; i < flows.length; i++) {
        given(flows[i], `qf.zSpread({ cashFlows[${i}] })`, "time", "cashFlow", "zeroRate");
      }
      const timeSpecs = flows.map((cf) => cf.time);
      const cfSpecs = flows.map((cf) => cf.cashFlow);
      const rateSpecs = flows.map((cf) => cf.zeroRate);
      const allConst =
        timeSpecs.every((v): v is number => typeof v === "number") &&
        cfSpecs.every((v): v is number => typeof v === "number") &&
        rateSpecs.every((v): v is number => typeof v === "number");
      for (let i = 0; i < flows.length; i++) {
        const cf = flows[i]!;
        if (typeof cf.time === "number" && !Number.isFinite(cf.time)) fail("E-TYPE", `cashFlows[${i}].time must be finite.`);
        if (typeof cf.cashFlow === "number" && !Number.isFinite(cf.cashFlow)) fail("E-TYPE", `cashFlows[${i}].cashFlow must be finite.`);
        if (typeof cf.zeroRate === "number" && !Number.isFinite(cf.zeroRate)) fail("E-TYPE", `cashFlows[${i}].zeroRate must be finite.`);
      }
      const indices = Array.from({ length: flows.length }, (_, i) => i + 1);

      const buildFloatArr = (
        rec: Readonly<Record<string, unknown>>,
        idxExpr: QfIntArrExpr,
        specs: readonly (string | number)[],
        label: string,
      ): QfFloatArrExpr => {
        if (specs.every((v): v is number => typeof v === "number")) {
          return lit(specs, t.Array(t.Float64)) as unknown as QfFloatArrExpr;
        }
        const first = specs[0]!;
        if (typeof first === "string" && specs.every((v) => v === first)) {
          const c = colOrConst(rec, first, `${label}[0]`);
          return idxExpr.arr.map(() => c) as unknown as QfFloatArrExpr;
        }
        if (specs.length === 1) {
          const c = colOrConst(rec, first, `${label}[0]`);
          return idxExpr.arr.map(() => c) as unknown as QfFloatArrExpr;
        }
        return idxExpr.arr.map((i) =>
          when(
            specs.slice(0, -1).map((sp, k) => [i.eq(k + 1), colOrConst(rec, sp, `${label}[${k}]`)] as const),
            colOrConst(rec, specs[specs.length - 1]!, `${label}[${specs.length - 1}]`),
          ),
        ) as unknown as QfFloatArrExpr;
      };

      const sIdx = "__qf_zs_idx";
      const sT = "__qf_zs_t";
      const sW = "__qf_zs_w";
      const sCf = "__qf_zs_cf";
      const sR = "__qf_zs_r";
      const sNPer = "__qf_zs_np";
      const sMkt = "__qf_zs_mkt";
      const sZ = "__qf_zs_z";
      const sPv = "__qf_zs_pv";
      const sFx = "__qf_zs_fx";
      const sDfx = "__qf_zs_dfx";
      const fCol = (r: Readonly<Record<string, unknown>>, name: string): QfFloatExpr => r[name] as QfFloatExpr;
      const lo = lit(minSpread, t.Float64) as unknown as QfFloatExpr;
      const hi = lit(maxSpread, t.Float64) as unknown as QfFloatExpr;
      const initConst =
        typeof initSpread === "number" ? Math.min(maxSpread, Math.max(minSpread, initSpread)) : undefined;
      const priceColName = typeof opts.price === "string" ? ident(opts.price) : undefined;
      const getMkt = (rec: Readonly<Record<string, unknown>>): QfFloatExpr =>
        priceColName !== undefined ? (rec[priceColName] as QfFloatExpr) : fCol(rec, sMkt);
      const idxLit = lit(indices, t.Array(t.Int64)) as unknown as QfIntArrExpr;

      return ((frame: Frame<S>) => {
        requireFrame(frame, "qf.zSpread");
        requireColOrConst(frame, opts.price, { numeric: true, caller: "qf.zSpread", label: "price" });
        for (let i = 0; i < flows.length; i++) {
          const cf = flows[i]!;
          requireColOrConst(frame, cf.time, { numeric: true, caller: "qf.zSpread", label: `cashFlows[${i}].time` });
          requireColOrConst(frame, cf.cashFlow, { numeric: true, caller: "qf.zSpread", label: `cashFlows[${i}].cashFlow` });
          requireColOrConst(frame, cf.zeroRate, { numeric: true, caller: "qf.zSpread", label: `cashFlows[${i}].zeroRate` });
        }

        let cur: Frame<DynamicSchema> = frame.untyped();
        const initZExpr =
          initConst !== undefined
            ? (lit(initConst, t.Float64) as unknown as QfFloatExpr)
            : clampExpr(asFloatExpr(initSpread, "initial"), minSpread, maxSpread);

        if (compounding === "continuous") {
          const negTLit = allConst
            ? (lit((timeSpecs as number[]).map((ti) => -ti), t.Array(t.Float64)) as unknown as QfFloatArrExpr)
            : undefined;
          const wLit = allConst
            ? (lit(
                flows.map((cf) => (cf.cashFlow as number) * Math.exp(-(cf.zeroRate as number) * (cf.time as number))),
                t.Array(t.Float64),
              ) as unknown as QfFloatArrExpr)
            : undefined;
          const getIdx = (rec: Readonly<Record<string, unknown>>): QfIntArrExpr => (allConst ? idxLit : asIntArr(rec[sIdx]!));
          const getNegT = (rec: Readonly<Record<string, unknown>>): QfFloatArrExpr => (negTLit ?? asFloatArr(rec[sT]!));
          const getW = (rec: Readonly<Record<string, unknown>>): QfFloatArrExpr => (wLit ?? asFloatArr(rec[sW]!));

          if (allConst) {
            cur = cur
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                return {
                  ...(priceColName === undefined ? { [sMkt]: colOrConst(rec, opts.price, "price") } : {}),
                  [sZ]: initZExpr,
                };
              })
              .untyped();
          } else {
            cur = cur
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                return {
                  [sIdx]: idxLit,
                  ...(priceColName === undefined ? { [sMkt]: colOrConst(rec, opts.price, "price") } : {}),
                  [sZ]: initZExpr,
                };
              })
              .untyped()
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                const idxExpr = asIntArr(r[sIdx]!);
                return {
                  [sT]: buildFloatArr(rec, idxExpr, timeSpecs, "cashFlows.time").arr.map((ti) => ti.neg()),
                  [sCf]: buildFloatArr(rec, idxExpr, cfSpecs, "cashFlows.cashFlow"),
                  [sR]: buildFloatArr(rec, idxExpr, rateSpecs, "cashFlows.zeroRate"),
                };
              })
              .untyped()
              .assign((r) => {
                const idxExpr = asIntArr(r[sIdx]!);
                const negTs = asFloatArr(r[sT]!);
                const cfs = asFloatArr(r[sCf]!);
                const rs = asFloatArr(r[sR]!);
                return {
                  [sW]: idxExpr.arr.map((i) => cfs.arr.at(i).mul(rs.arr.at(i).mul(negTs.arr.at(i)).exp())),
                };
              })
              .untyped()
              .drop(sCf as never, sR as never)
              .untyped();
          }

          for (let iter = 0; iter < iterations; iter++) {
            cur = cur
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                const idxExpr = getIdx(rec);
                const w = getW(rec);
                const negTs = getNegT(rec);
                const z = fCol(rec, sZ);
                return {
                  [sPv]: idxExpr.arr.map((i) => w.arr.at(i).mul(z.mul(negTs.arr.at(i)).exp())),
                };
              })
              .untyped()
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                const idxExpr = getIdx(rec);
                const pv = asFloatArr(r[sPv]!);
                const negTs = getNegT(rec);
                const mkt = getMkt(rec);
                return {
                  [sFx]: pv.arr.sum().sub(mkt),
                  [sDfx]: idxExpr.arr.map((i) => pv.arr.at(i).mul(negTs.arr.at(i))).arr.sum(),
                };
              })
              .untyped()
              .assign((r) => {
                const rec = r as unknown as Readonly<Record<string, unknown>>;
                const z = fCol(rec, sZ);
                const fx = fCol(rec, sFx);
                const dfx = fCol(rec, sDfx);
                const cand = z.sub(fx.div(dfx)) as unknown as QfFloatExpr;
                return {
                  [sZ]: when(
                    [[fx.abs().le(tolerance).or(dfx.abs().le(minDeriv)), z]],
                    when(
                      [
                        [cand.lt(lo), lo],
                        [cand.gt(hi), hi],
                      ],
                      cand,
                    ),
                  ),
                };
              })
              .untyped();
          }

          cur = cur
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const idxExpr = getIdx(rec);
              const w = getW(rec);
              const negTs = getNegT(rec);
              const z = fCol(rec, sZ);
              const mkt = getMkt(rec);
              return {
                [sFx]: idxExpr.arr.map((i) => w.arr.at(i).mul(z.mul(negTs.arr.at(i)).exp())).arr.sum().sub(mkt),
              };
            })
            .untyped()
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const z = fCol(rec, sZ);
              const residual = fCol(rec, sFx);
              const conv = residual.abs().le(tolerance).fillNull(false);
              return {
                [outName]: nullOnNonConverged ? when([[conv, z]], null) : z,
                [residualName]: residual,
                [convergedName]: conv,
              };
            })
            .untyped();

          const drops = [sZ, sPv, sFx, sDfx];
          if (!allConst) drops.push(sIdx, sT, sW);
          if (priceColName === undefined) drops.push(sMkt);
          return withOptionalRoles(cur.drop(...(drops as never[])).untyped(), {
            measures: Object.freeze([
              Object.freeze([outName, nonAdditiveRole("Bond Z-spread cannot be summed or naively averaged without duration/notional weighting.")] as const),
            ]),
          }).typed<ZSpreadSchema<S, As>>();
        }

        // Periodic compounding via exact substitution u = z / m, b0_i = 1 + r_i / m, nPer_i = -m * t_i:
        // PV(u) = sum_i cf_i * (b0_i + u)^(nPer_i), PV'(u) = sum_i pv_i * nPer_i / (b0_i + u), z = u * m.
        const loUNum = minSpread / freq;
        const hiUNum = maxSpread / freq;
        const loU = lit(loUNum, t.Float64) as unknown as QfFloatExpr;
        const hiU = lit(hiUNum, t.Float64) as unknown as QfFloatExpr;
        const minDerivU = minDeriv * freq;
        const cfLit = allConst ? (lit(cfSpecs as number[], t.Array(t.Float64)) as unknown as QfFloatArrExpr) : undefined;
        const b0Vals = allConst ? (rateSpecs as number[]).map((ri) => 1 + ri / freq) : undefined;
        const b0Lit = b0Vals ? (lit(b0Vals, t.Array(t.Float64)) as unknown as QfFloatArrExpr) : undefined;
        const nPerLit = allConst
          ? (lit((timeSpecs as number[]).map((ti) => -freq * ti), t.Array(t.Float64)) as unknown as QfFloatArrExpr)
          : undefined;
        // For constant schedules, clamp u >= max(loU, 1e-9 - min(b0)) once so every (b0_i + u) > 0 with zero per-element CASE overhead.
        const constMinB0 = b0Vals ? Math.min(...b0Vals) : undefined;
        const effLoUNum = constMinB0 !== undefined ? Math.max(loUNum, 1e-9 - constMinB0) : loUNum;
        const effHiUNum = Math.max(hiUNum, effLoUNum);
        const effLoU = lit(effLoUNum, t.Float64) as unknown as QfFloatExpr;
        const effHiU = lit(effHiUNum, t.Float64) as unknown as QfFloatExpr;
        const initUExpr =
          initConst !== undefined
            ? (lit(Math.min(effHiUNum, Math.max(effLoUNum, initConst / freq)), t.Float64) as unknown as QfFloatExpr)
            : clampExpr(initZExpr.div(freq) as unknown as QfFloatExpr, effLoUNum, effHiUNum);
        const getIdx = (rec: Readonly<Record<string, unknown>>): QfIntArrExpr => (allConst ? idxLit : asIntArr(rec[sIdx]!));
        const getCf = (rec: Readonly<Record<string, unknown>>): QfFloatArrExpr => (cfLit ?? asFloatArr(rec[sCf]!));
        const getB0 = (rec: Readonly<Record<string, unknown>>): QfFloatArrExpr => (b0Lit ?? asFloatArr(rec[sR]!));
        const getNPer = (rec: Readonly<Record<string, unknown>>): QfFloatArrExpr => (nPerLit ?? asFloatArr(rec[sNPer]!));

        if (allConst) {
          cur = cur
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              return {
                ...(priceColName === undefined ? { [sMkt]: colOrConst(rec, opts.price, "price") } : {}),
                [sZ]: initUExpr,
              };
            })
            .untyped();
        } else {
          cur = cur
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              return {
                [sIdx]: idxLit,
                ...(priceColName === undefined ? { [sMkt]: colOrConst(rec, opts.price, "price") } : {}),
                [sZ]: initUExpr,
              };
            })
            .untyped()
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const idxExpr = asIntArr(r[sIdx]!);
              return {
                [sNPer]: buildFloatArr(rec, idxExpr, timeSpecs, "cashFlows.time").arr.map((ti) => ti.mul(-freq)),
                [sCf]: buildFloatArr(rec, idxExpr, cfSpecs, "cashFlows.cashFlow"),
                [sR]: buildFloatArr(rec, idxExpr, rateSpecs, "cashFlows.zeroRate").arr.map((ri) => lit(1, t.Float64).add(ri.div(freq))),
              };
            })
            .untyped();
        }

        const sBad = "__qf_zs_bad";
        for (let iter = 0; iter < iterations; iter++) {
          cur = cur
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const idxExpr = getIdx(rec);
              const cfs = getCf(rec);
              const b0 = getB0(rec);
              const nPer = getNPer(rec);
              const u = fCol(rec, sZ);
              return {
                [sPv]: idxExpr.arr.map((i) => {
                  const base = b0.arr.at(i).add(u);
                  const safeBase = allConst ? base : when([[base.gt(1e-12), base]], lit(1, t.Float64));
                  return cfs.arr.at(i).mul(safeBase.pow(nPer.arr.at(i)));
                }),
              };
            })
            .untyped()
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const idxExpr = getIdx(rec);
              const pv = asFloatArr(r[sPv]!);
              const b0 = getB0(rec);
              const nPer = getNPer(rec);
              const u = fCol(rec, sZ);
              const mkt = getMkt(rec);
              return {
                [sFx]: pv.arr.sum().sub(mkt),
                [sDfx]: idxExpr.arr
                  .map((i) => {
                    const base = b0.arr.at(i).add(u);
                    const safeBase = allConst ? base : when([[base.gt(1e-12), base]], lit(1, t.Float64));
                    return pv.arr.at(i).mul(nPer.arr.at(i)).div(safeBase);
                  })
                  .arr.sum(),
              };
            })
            .untyped()
            .assign((r) => {
              const rec = r as unknown as Readonly<Record<string, unknown>>;
              const u = fCol(rec, sZ);
              const fx = fCol(rec, sFx);
              const dfx = fCol(rec, sDfx);
              const cand = u.sub(fx.div(dfx)) as unknown as QfFloatExpr;
              return {
                [sZ]: when(
                  [[fx.abs().le(tolerance).or(dfx.abs().le(minDerivU)), u]],
                  when(
                    [
                      [cand.lt(effLoU), effLoU],
                      [cand.gt(effHiU), effHiU],
                    ],
                    cand,
                  ),
                ),
              };
            })
            .untyped();
        }

        cur = cur
          .assign((r) => {
            const rec = r as unknown as Readonly<Record<string, unknown>>;
            const idxExpr = getIdx(rec);
            const cfs = getCf(rec);
            const b0 = getB0(rec);
            const nPer = getNPer(rec);
            const u = fCol(rec, sZ);
            const mkt = getMkt(rec);
            return {
              [sFx]: idxExpr.arr
                .map((i) => {
                  const base = b0.arr.at(i).add(u);
                  const safeBase = allConst ? base : when([[base.gt(1e-12), base]], lit(1, t.Float64));
                  return cfs.arr.at(i).mul(safeBase.pow(nPer.arr.at(i)));
                })
                .arr.sum()
                .sub(mkt),
              ...(!allConst ? { [sBad]: b0.arr.filter((b) => b.add(u).le(0)).arr.len() } : {}),
            };
          })
          .untyped()
          .assign((r) => {
            const rec = r as unknown as Readonly<Record<string, unknown>>;
            const u = fCol(rec, sZ);
            const z = u.mul(freq);
            const residual = fCol(rec, sFx);
            const ok = allConst ? u.le(hiU).and(u.ge(loU)) : (r[sBad] as unknown as Expr<TInt, false>).eq(0);
            const conv = ok.and(residual.abs().le(tolerance)).fillNull(false);
            return {
              [outName]: nullOnNonConverged ? when([[conv, z]], null) : when([[ok, z]], null),
              [residualName]: when([[ok, residual]], null),
              [convergedName]: conv,
            };
          })
          .untyped();

        const drops = [sZ, sPv, sFx, sDfx];
        if (!allConst) drops.push(sIdx, sCf, sR, sNPer, sBad);
        if (priceColName === undefined) drops.push(sMkt);
        return withOptionalRoles(cur.drop(...(drops as never[])).untyped(), {
          measures: Object.freeze([
            Object.freeze([outName, nonAdditiveRole("Bond Z-spread cannot be summed or naively averaged without duration/notional weighting.")] as const),
          ]),
        }).typed<ZSpreadSchema<S, As>>();
      }) as FrameFn<S, ZSpreadSchema<S, As>>;
    }

    const bondOptsObj = opts as ZSpreadBondOptions<As>;
    const bondSolver = solveFixedBondYield<S, ZSpreadSchema<S, As>>({
      caller: "qf.zSpread",
      price: bondOptsObj.price,
      couponRate: bondOptsObj.couponRate,
      maturity: bondOptsObj.maturity,
      face: bondOptsObj.face,
      frequency: bondOptsObj.frequency,
      zeroRate: bondOptsObj.zeroRate,
      as: asName,
      initial: opts.initial,
      min: minSpread,
      max: maxSpread,
      iterations,
      tolerance,
      nullOnNonConverged,
    });
    return ((frame: Frame<S>) => {
      const out = bondSolver(frame);
      return withOptionalRoles(out.untyped(), {
        assumptions: Object.freeze([
          "qf.zSpread(bond): flat zeroRate scalar (G-spread approximation rather than term zero curve)",
        ]),
        measures: Object.freeze([
          Object.freeze([asName, nonAdditiveRole("Bond Z-spread cannot be summed or naively averaged without duration/notional weighting.")] as const),
        ]),
      }).typed<ZSpreadSchema<S, As>>();
    }) as FrameFn<S, ZSpreadSchema<S, As>>;
  },
);

/**
 * Structural Merton (1974) credit model treating equity as a European call on firm assets `V` with strike `debt` `D`:
 * returns `{ equityValue, debtValue, d1, d2, distanceToDefault, riskNeutralPd, physicalPd, impliedSpread }`.
 * Computes `debtValue = D * exp(-r * T) * N(d2) + V * N(-d1)` directly to avoid catastrophic cancellation
 * on low-leverage firms (`debtValue > 0` and `impliedSpread >= 0`).
 * Returns `NULL` when `assetValue <= 0 || debt <= 0 || assetVol <= 0 || time <= 0`.
 */
export const mertonCredit: (opts: MertonCreditOptions) => MertonCreditResult = /* @__PURE__ */ takes(
  "qf.mertonCredit",
  "1 assetValue debt rate assetVol time drift",
  (opts: MertonCreditOptions): MertonCreditResult => {
    if (!opts || typeof opts !== "object") fail("E-TYPE", "qf.mertonCredit() takes an options record.");
    const V = asFloatExpr(opts.assetValue, "assetValue");
    const D = asFloatExpr(opts.debt, "debt");
    const r = asFloatExpr(opts.rate, "rate");
    const sigma = asFloatExpr(opts.assetVol, "assetVol");
    const T = asFloatExpr(opts.time, "time");
    const mu = opts.drift !== undefined ? asFloatExpr(opts.drift, "drift") : r;

    const valid = V.gt(0).and(D.gt(0)).and(sigma.gt(0)).and(T.gt(0)).and(r.notNull()).and(mu.notNull());
    const safeV = when([[V.gt(0), V]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const safeD = when([[D.gt(0), D]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const safeSig = when([[sigma.gt(0), sigma]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const safeT = when([[T.gt(0), T]], lit(1, t.Float64)) as unknown as QfFloatExpr;

    const sqrtT = safeT.sqrt() as unknown as QfFloatExpr;
    const volSqrtT = safeSig.mul(sqrtT) as unknown as QfFloatExpr;
    const logVD = safeV.div(safeD).ln() as unknown as QfFloatExpr;
    const halfVar = safeSig.mul(safeSig).mul(0.5) as unknown as QfFloatExpr;

    const d1Inner = logVD.add(r.add(halfVar).mul(safeT)).div(volSqrtT) as unknown as QfFloatExpr;
    const d2Inner = d1Inner.sub(volSqrtT) as unknown as QfFloatExpr;
    const ddInner = logVD.add(mu.sub(halfVar).mul(safeT)).div(volSqrtT) as unknown as QfFloatExpr;

    const discD = safeD.mul(r.mul(safeT).neg().exp()) as unknown as QfFloatExpr;
    const nd1 = normCdf(d1Inner);
    const nd2 = normCdf(d2Inner);
    const nNegD1 = normCdf(d1Inner.neg() as unknown as QfFloatExpr);
    const equityInner = safeV.mul(nd1).sub(discD.mul(nd2)) as unknown as QfFloatExpr;
    // Direct put-call parity form avoids V - equityValue cancellation when V >> D:
    const debtInner = discD.mul(nd2).add(safeV.mul(nNegD1)) as unknown as QfFloatExpr;
    const rnPdInner = normCdf(d2Inner.neg() as unknown as QfFloatExpr);
    const physPdInner = normCdf(ddInner.neg() as unknown as QfFloatExpr);
    const safeDebt = when([[debtInner.gt(0), debtInner]], lit(1, t.Float64)) as unknown as QfFloatExpr;
    const spreadInner = safeDebt.div(safeD).ln().neg().div(safeT).sub(r) as unknown as QfFloatExpr;

    return Object.freeze({
      equityValue: when([[valid, equityInner]], null) as unknown as QfFloatExpr,
      debtValue: when([[valid, debtInner]], null) as unknown as QfFloatExpr,
      d1: when([[valid, d1Inner]], null) as unknown as QfFloatExpr,
      d2: when([[valid, d2Inner]], null) as unknown as QfFloatExpr,
      distanceToDefault: when([[valid, ddInner]], null) as unknown as QfFloatExpr,
      riskNeutralPd: when([[valid, rnPdInner]], null) as unknown as QfFloatExpr,
      physicalPd: when([[valid, physPdInner]], null) as unknown as QfFloatExpr,
      impliedSpread: when([[valid.and(debtInner.gt(0)), spreadInner]], null) as unknown as QfFloatExpr,
    });
  },
);
