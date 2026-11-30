// chdf: the core entry point. `guide()` lives in `chdf/guide` (src/guide.ts,
// decision 0022), and `toSource()`/`parseSource()` live in `chdf/source`
// (src/source.ts, decisions 0066 and 0076).
//
// The public types are the contracts (spec/contracts.ts), not whatever the
// implementation happens to infer: every export here is typed by them, and
// held at run time to the arguments and options they give it (takes.ts). What the
// contracts describe and this build lacks fails at run time with E-CAPABILITY
// and says so by name.

import type * as C from "../spec/contracts.ts";
import { catalog as catalogImpl } from "./catalog.ts";
import { fnName, ident } from "./classify.ts";
import { connectImpl } from "./connect.ts";
import { ChdfError, notYet } from "./errors.ts";
import { ago as agoImpl, ascSpec, count as countImpl, descSpec, law as lawImpl, literal, param as paramImpl, ranking, rawSql, serverCall, when as whenImpl } from "./expr.ts";
import { formula, whereFormula } from "./formula.ts";
import { tableRef as tableRefImpl } from "./frame.ts";
import { loadPlan as loadPlanImpl } from "./load.ts";
import { canonicalize as canonicalizeImpl, planHash as planHashImpl } from "./plan.ts";
import { takes } from "./takes.ts";
import { t as tImpl } from "./types.ts";
import { wireParams } from "./wire.ts";

export const t = tImpl as unknown as C.TypeSpecs;
export const tableRef = takes("tableRef", 3, tableRefImpl) as unknown as typeof C.tableRef;
export const count = takes("count", 0, countImpl) as unknown as typeof C.count;
export const rowNumber = takes("rowNumber", "1 orderBy", (options?: unknown) => ranking("rowNumber", options)) as unknown as typeof C.rowNumber;
export const rank = takes("rank", "1 orderBy", (options?: unknown) => ranking("rank", options)) as unknown as typeof C.rank;
export const denseRank = takes("denseRank", "1 orderBy", (options?: unknown) => ranking("denseRank", options)) as unknown as typeof C.denseRank;
export const asc = takes("asc", "2 nulls collate", ascSpec) as unknown as typeof C.asc;
export const desc = takes("desc", "2 nulls collate", descSpec) as unknown as typeof C.desc;
export const param = paramImpl as unknown as C.ParamBuilder;
export const canonicalize = takes("canonicalize", 1, canonicalizeImpl) as unknown as typeof C.canonicalize;
export const planHash = takes("planHash", 1, planHashImpl) as unknown as typeof C.planHash;
export const loadPlan = takes("loadPlan", "2 mode allowFunctions maxNodes maxDepth", loadPlanImpl) as unknown as typeof C.loadPlan;
export const catalog = takes("catalog", "2 roles", catalogImpl) as unknown as typeof C.catalog;

export const lit = takes("lit", 2, literal) as unknown as typeof C.lit;
export const ago = takes("ago", 1, agoImpl) as unknown as typeof C.ago;
export const when = takes("when", 2, whenImpl) as unknown as typeof C.when;
export const law = lawImpl as unknown as typeof C.law;

// Specified, not built yet. Each exists so that what type-checks also loads,
// and refuses by name instead of failing as "not a function". dogfood/coverage.ts
// counts these, so nothing here is updated by hand when one is built.
const later = <T>(name: string): T => ((): never => notYet(`${name}()`)) as unknown as T;

/** The roles of a plan's output: the plan bound to the snapshot's tables, with the roles each has there (spec §8.1). */
export const rolesOf = takes("rolesOf", 2, (plan: unknown, snapshot: unknown): unknown => (catalogImpl(snapshot) as { frame(plan: unknown): { roles(): unknown } }).frame(plan).roles()) as unknown as typeof C.rolesOf;
export const expr = formula as unknown as typeof C.expr;
export const where = whereFormula as unknown as typeof C.where;
/** `sql\`...\``: a raw fragment (§5.5). Opaque, and refused in safe mode (L11). */
export const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => rawSql(strings, values)) as unknown as typeof C.sql;
export const connect = takes("connect", "1 url auth databases snapshot transport budget cache roles observe concurrency idleTimeout", connectImpl) as unknown as typeof C.connect;
/**
 * `fn.<name>` and `aggFn.<name>` (§5.5): any name that is a function name by its grammar is a property, and its call is a node.
 * Neither is thenable (L1), and both are quiet for symbols, so that a console can print them.
 */
const calls = <T>(aggregate: boolean): T =>
  new Proxy(Object.freeze(Object.create(null) as object), {
    has: (_, key) => typeof key === "string" && key !== "then",
    get: (_, key) => (typeof key === "symbol" || key === "then" ? undefined : (fnName(key), (...args: unknown[]) => serverCall(key, args, aggregate))),
  }) as T;
export const fn = calls<C.FnNamespace>(false);
export const aggFn = calls<C.AggFnNamespace>(true);
/** The two classifiers are built (spec §3.1 rule 8); the constructors beside them are not yet. */
export const build: C.Builders = Object.freeze({
  planOf: later<C.Builders["planOf"]>("build.planOf"),
  exprOf: later<C.Builders["exprOf"]>("build.exprOf"),
  frame: later<C.Builders["frame"]>("build.frame"),
  row: later<C.Builders["row"]>("build.row"),
  agg: later<C.Builders["agg"]>("build.agg"),
  ident: takes("build.ident", 1, ident),
  fnName: takes("build.fnName", 1, fnName),
});

export { ChdfError, wireParams };
export type * from "../spec/contracts.ts";
