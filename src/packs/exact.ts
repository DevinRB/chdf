// Exact integer statistics in Int256 exported via `exact` from `chdf` (§3.2, §17; S11, S12, S14; decisions 0043, 0097; P1 #176).
//
// Pure, zero runtime dependencies, zero custom IR nodes, zero new lowerings.
// Every function expands to core `chdf` `Agg` expressions (`cast(t.Int256)`, `sum({ minCount })`,
// `count()`, `mul`, `sub`, `div`, `pow`) before a plan exists, so plans round-trip cleanly through
// `loadPlan` and `toSource`/`parseSource`.
//
// Scope & non-goals (documented per #176):
// - Supported inputs: integer row expressions up to 64 bits (`Int8..Int64`, `UInt8..UInt64`, nullable or not).
//   Every product of two <=64-bit integers fits in 128 bits, and sums of products over up to ~2^62 rows
//   plus `n * sum(x^2) - sum(x)^2` fit cleanly inside signed `Int256` without overflow or precision loss.
// - NOT covered:
//   * `.distinct()` combinators (exact integer sums over distinct values require distinct deduplication);
//   * integers wider than 64 bits (`Int128`, `UInt128`, `Int256`, `UInt256`), whose products exceed 256 bits;
//   * `Decimal` columns (S13: exact decimal arithmetic is governed by scale/overflow rules in core);
//   * `quantile` (exact order statistics are handled by core `quantileExactInclusive` / `quantile`).
//
// Measured cost on 2M Int64 rows (`2^53 + (number % 10)`, median of 5 runs):
// - ClickHouse 26.8.51.4:
//   * `exact.wavg`: 98.0 ms vs core `wavg` 24.9 ms (3.9x); returns exact 9007199254740996 vs core 9007199254740992
//   * `exact.var`:  54.6 ms vs core `var`  37.2 ms (1.5x); returns exact 8.250004125 vs core 22.328
//   * `exact.std`:  61.5 ms vs core `std`  32.7 ms (1.9x); returns exact 2.872282041 vs core 5.165
//   * `exact.cov`: 209.1 ms vs core `cov`  37.4 ms (5.6x); returns exact 2.000001000 vs core 2.200
// - ClickHouse 26.11.6.4:
//   * `exact.wavg`: 93.5 ms vs core `wavg` 23.1 ms (4.0x)
//   * `exact.var`:  59.8 ms vs core `var`  38.1 ms (1.6x)
//   * `exact.std`:  51.3 ms vs core `std`  31.4 ms (1.6x)
//   * `exact.cov`:  76.4 ms vs core `cov`  35.3 ms (2.2x)

import type * as C from "../../spec/contracts.ts";
import type { Agg, ExactDdofOptions, Expr, NarrowInt, TFloat } from "../../spec/contracts.ts";
import { ChdfError } from "../errors.ts";
import { count } from "../expr.ts";
import { takes } from "../takes.ts";
import { t as tImpl } from "../types.ts";

const t = tImpl as unknown as C.TypeSpecs;

export type { ExactDdofOptions, NarrowInt };

type RuntimeExpr = Expr<NarrowInt, boolean> & {
  readonly grain?: string;
  readonly rt?: { readonly kind: string; readonly bits?: number; readonly text?: string };
  cast(type: unknown): any;
  notNull(): any;
  count(): any;
};

function requireNarrowInt(value: unknown, fnName: string, role: string): RuntimeExpr {
  if (!value || typeof value !== "object" || typeof (value as RuntimeExpr).cast !== "function" || typeof (value as RuntimeExpr).notNull !== "function") {
    throw new ChdfError("E-TYPE", `${fnName} requires a row expression for ${role}.`);
  }
  const ex = value as RuntimeExpr;
  if (ex.grain !== undefined && ex.grain !== "row") {
    throw new ChdfError("E-TYPE", `${fnName} takes a row expression for ${role}, not a ${ex.grain} expression.`);
  }
  const rt = ex.rt;
  if (rt && rt.kind !== "any") {
    if (rt.kind !== "int" || (rt.bits !== undefined && rt.bits > 64)) {
      throw new ChdfError(
        "E-TYPE",
        `${fnName} only supports integer columns up to 64 bits (got ${rt.text || rt.kind}). Integers wider than 64 bits, floats, and decimals (S13) are outside exact.*.`,
      );
    }
  }
  return ex;
}

function readDdof(options: unknown, fnName: string): 0 | 1 {
  if (options === undefined) return 1;
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new ChdfError("E-TYPE", `${fnName} options must be an object with { ddof?: 0 | 1 }.`);
  }
  const rec = options as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (key !== "ddof") throw new ChdfError("E-TYPE", `${fnName} does not accept option ${JSON.stringify(key)}; it takes ddof.`);
  }
  const ddof = rec["ddof"];
  if (ddof === undefined) return 1;
  if (ddof !== 0 && ddof !== 1) {
    throw new ChdfError("E-TYPE", `${fnName}({ ddof }) must be 0 or 1, got ${String(ddof)}.`);
  }
  return ddof;
}

function wavgImpl<T1 extends NarrowInt, N1 extends boolean, T2 extends NarrowInt, N2 extends boolean>(
  x: Expr<T1, N1>,
  w: Expr<T2, N2>,
): Agg<TFloat, true> {
  const rx = requireNarrowInt(x, "exact.wavg", "value");
  const rw = requireNarrowInt(w, "exact.wavg", "weight");
  const joint = rx.notNull().and(rw.notNull());
  const x256 = rx.cast(t.Int256);
  const w256 = rw.cast(t.Int256);
  const num = x256.mul(w256).sum({ minCount: 1 }).where(joint);
  const den = w256.sum({ minCount: 1 }).where(joint);
  return num.div(den) as Agg<TFloat, true>;
}

/**
 * Exact weighted average `sum(x * w) / sum(w)` in `Int256` for <=64-bit integers, rounded once to `Float64`.
 * Preserves full accuracy past 2^53 and when large positive/negative weights cancel (E19, decision 0043).
 *
 * Joint sample (S21): rows where either `x` or `w` is NULL are skipped; an empty joint sample returns NULL (S4).
 * Does not cover `.distinct()`, >64-bit integers, decimals (S13), or `quantile`.
 */
export const wavg: typeof C.exact.wavg = /* @__PURE__ */ takes(
  "exact.wavg",
  2,
  wavgImpl as (...args: never[]) => unknown,
) as unknown as typeof C.exact.wavg;

function exactVarImpl<T extends NarrowInt, N extends boolean>(
  x: Expr<T, N>,
  options?: ExactDdofOptions,
): Agg<TFloat, true> {
  const rx = requireNarrowInt(x, "exact.var", "value");
  const ddof = readDdof(options, "exact.var");
  const minCount = ddof + 1;
  const x256 = rx.cast(t.Int256);
  const n = rx.count().cast(t.Int256);
  const s1 = x256.sum({ minCount });
  const s2 = x256.mul(x256).sum({ minCount });
  const num = n.mul(s2).sub(s1.mul(s1));
  const den = ddof === 0 ? n.mul(n) : n.mul(n.sub(ddof));
  return num.div(den) as Agg<TFloat, true>;
}

/**
 * Exact variance `(n * sum(x^2) - sum(x)^2) / (n * (n - ddof))` in `Int256` for <=64-bit integers,
 * rounded once to `Float64`. Eliminates catastrophic cancellation for values far from zero and close
 * together (e.g. `2147483647, 2147483647, 2147483646` -> exact `2/9`, E19, decision 0043).
 *
 * Defaults to sample variance (`ddof: 1`, S12); returns NULL when non-NULL count < `ddof + 1` (S4, S12).
 * Does not cover `.distinct()`, >64-bit integers, decimals (S13), or `quantile`.
 */
const exactVar: typeof C.exact.var = /* @__PURE__ */ takes(
  "exact.var",
  "2 ddof",
  exactVarImpl as (...args: never[]) => unknown,
) as unknown as typeof C.exact.var;

export { exactVar as var };

function stdImpl<T extends NarrowInt, N extends boolean>(
  x: Expr<T, N>,
  options?: ExactDdofOptions,
): Agg<TFloat, true> {
  const rx = requireNarrowInt(x, "exact.std", "value");
  const ddof = readDdof(options, "exact.std");
  return (exactVarImpl(rx, { ddof }) as any).pow(0.5) as Agg<TFloat, true>;
}

/**
 * Exact standard deviation `sqrt(exact.var(x, options))` in `Int256` for <=64-bit integers,
 * rounded once to `Float64` (E19, decision 0043).
 *
 * Defaults to sample standard deviation (`ddof: 1`, S12); returns NULL when non-NULL count < `ddof + 1`.
 * Does not cover `.distinct()`, >64-bit integers, decimals (S13), or `quantile`.
 */
export const std: typeof C.exact.std = /* @__PURE__ */ takes(
  "exact.std",
  "2 ddof",
  stdImpl as (...args: never[]) => unknown,
) as unknown as typeof C.exact.std;

function covImpl<T1 extends NarrowInt, N1 extends boolean, T2 extends NarrowInt, N2 extends boolean>(
  x: Expr<T1, N1>,
  y: Expr<T2, N2>,
  options?: ExactDdofOptions,
): Agg<TFloat, true> {
  const rx = requireNarrowInt(x, "exact.cov", "first argument");
  const ry = requireNarrowInt(y, "exact.cov", "second argument");
  const ddof = readDdof(options, "exact.cov");
  const minCount = ddof + 1;
  const joint = rx.notNull().and(ry.notNull());
  const x256 = rx.cast(t.Int256);
  const y256 = ry.cast(t.Int256);
  const n = (count().where(joint) as any).cast(t.Int256);
  const sx = x256.sum({ minCount }).where(joint);
  const sy = y256.sum({ minCount }).where(joint);
  const sxy = x256.mul(y256).sum({ minCount }).where(joint);
  const num = n.mul(sxy).sub(sx.mul(sy));
  const den = ddof === 0 ? n.mul(n) : n.mul(n.sub(ddof));
  return num.div(den) as Agg<TFloat, true>;
}

/**
 * Exact covariance `(n * sum(x * y) - sum(x) * sum(y)) / (n * (n - ddof))` in `Int256` for <=64-bit integers,
 * rounded once to `Float64` (E19, decision 0043).
 *
 * Joint sample (S21): rows where either `x` or `y` is NULL are skipped; defaults to `ddof: 1` (S12)
 * and returns NULL when joint non-NULL count < `ddof + 1`.
 * Does not cover `.distinct()`, >64-bit integers, decimals (S13), or `quantile`.
 */
export const cov: typeof C.exact.cov = /* @__PURE__ */ takes(
  "exact.cov",
  "3 ddof",
  covImpl as (...args: never[]) => unknown,
) as unknown as typeof C.exact.cov;

/** Frozen namespace for `import { exact } from "chdf"` usage (§3.2, §5.6, §17; decision 0097). */
export const exact: typeof C.exact = /* @__PURE__ */ Object.freeze({
  wavg,
  var: exactVar,
  std,
  cov,
});
