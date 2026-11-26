// chdf: the public entry point.
//
// The public types are the contracts (spec/contracts.ts), not whatever the
// implementation happens to infer: every export here is typed by them. What the
// contracts describe and this build lacks fails at run time with E-CAPABILITY
// and says so by name.

import type * as C from "../spec/contracts.ts";
import { fnName, ident } from "./classify.ts";
import { ChdfError, notYet } from "./errors.ts";
import { count as countImpl, literal, param as paramImpl } from "./expr.ts";
import { tableRef as tableRefImpl } from "./frame.ts";
import { guide as guideImpl } from "./guide.ts";
import { loadPlan as loadPlanImpl } from "./load.ts";
import { canonicalize as canonicalizeImpl, planHash as planHashImpl } from "./plan.ts";
import { t as tImpl } from "./types.ts";
import { wireParams } from "./wire.ts";

export const t = tImpl as unknown as C.TypeSpecs;
export const tableRef = tableRefImpl as unknown as typeof C.tableRef;
export const count = countImpl as unknown as typeof C.count;
export const param = paramImpl as unknown as C.ParamBuilder;
export const canonicalize = canonicalizeImpl as unknown as typeof C.canonicalize;
export const planHash = planHashImpl as unknown as typeof C.planHash;
export const loadPlan = loadPlanImpl as unknown as typeof C.loadPlan;

export const lit = literal as unknown as typeof C.lit;
/** Rendered from the data files on each call (spec §14). A bundle that does not import it does not carry it. */
export const guide: typeof C.guide = guideImpl;

// Specified, not built yet. Each exists so that what type-checks also loads,
// and refuses by name instead of failing as "not a function". dogfood/coverage.ts
// counts these, so nothing here is updated by hand when one is built.
const later = <T>(name: string): T => ((): never => notYet(`${name}()`)) as unknown as T;
const laterNamespace = <T>(name: string): T =>
  new Proxy(Object.freeze({}), {
    // Not thenable (L1), and quiet for symbols so that a console can print it.
    has: (_, key) => typeof key === "string" && key !== "then",
    get: (_, key) => (typeof key === "symbol" || key === "then" ? undefined : notYet(`${name}.${key}`)),
  }) as T;

export const rolesOf = later<typeof C.rolesOf>("rolesOf");
export const ago = later<typeof C.ago>("ago");
export const when = later<typeof C.when>("when");
export const expr = later<typeof C.expr>("expr");
export const sql = later<typeof C.sql>("sql");
export const catalog = later<typeof C.catalog>("catalog");
export const connect = later<typeof C.connect>("connect");
export const toSource = later<typeof C.toSource>("toSource");
export const parseSource = later<typeof C.parseSource>("parseSource");
export const law = laterNamespace<typeof C.law>("law");
export const fn = laterNamespace<C.FnNamespace>("fn");
export const aggFn = laterNamespace<C.AggFnNamespace>("aggFn");
/** The two classifiers are built (spec §3.1 rule 8); the constructors beside them are not yet. */
export const build: C.Builders = Object.freeze({
  planOf: later<C.Builders["planOf"]>("build.planOf"),
  exprOf: later<C.Builders["exprOf"]>("build.exprOf"),
  frame: later<C.Builders["frame"]>("build.frame"),
  row: later<C.Builders["row"]>("build.row"),
  agg: later<C.Builders["agg"]>("build.agg"),
  ident,
  fnName,
});

export { ChdfError, wireParams };
export type * from "../spec/contracts.ts";
