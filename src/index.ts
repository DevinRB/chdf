// chdf: the core entry point (spec §3.2, decision 0097).
// Exports builders, SQL compiler, `connect()`, `catalog()`, semantic model helpers,
// local execution (`toLocal`), canonical source (`toSource`, `parseSource`), time-series
// helpers (`ts`), exact integer statistics (`exact`), and registers the ArrowStream + LZ4
// codec automatically (`import "./arrow.ts"`). Pure helpers remain tree-shakeable when unused.
//
// Separate entry points:
// - `chdf/sealed`: compiler-free, Arrow-free browser runtime for sealed manifests.
// - `chdf/arrow`:  standalone ArrowStream codec so `chdf/sealed` can opt into Arrow.
// - `chdf/seal`:   Node-only build-time sealer (`seal`, `pruneHashes`).
// - `chdf/guide`:  standalone DSL reference (`guide()`, decision 0022).
//
// The public types are the contracts (spec/contracts.ts), not whatever the
// implementation happens to infer: every export here is typed by them, and
// held at run time to the arguments and options they give it (takes.ts). What the
// contracts describe and this build lacks fails at run time with E-CAPABILITY
// and says so by name.

import "./arrow.ts";
import type * as C from "../spec/contracts.ts";
import { catalog as catalogImpl } from "./catalog.ts";
import { fnName, ident } from "./classify.ts";
import { CONNECT_URL_OPTS, connectFromEnvImpl, connectImpl } from "./connect.ts";
import { decodeCursor as decodeCursorImpl, encodeCursor as encodeCursorImpl } from "./cursor.ts";
import { ChdfError, fail } from "./errors.ts";
import { Ex, ago as agoImpl, agoDate as agoDateImpl, all as allImpl, any as anyImpl, ascSpec, coalesce as coalesceImpl, concat as concatImpl, concatWs as concatWsImpl, count as countImpl, descSpec, dictGetImpl, geo as geoImpl, greatest as greatestImpl, isDeferred, law as lawImpl, least as leastImpl, literal, now as nowImpl, nthValue as nthValueImpl, param as paramImpl, ranking, rawSql, serverCall, subqueryImpl, typeSpec, when as whenImpl, windowFunnel as windowFunnelImpl, windowSpec } from "./expr.ts";
import { formatSql as formatSqlImpl } from "./format.ts";
import { formula, whereFormula } from "./formula.ts";
import { Fr, frameFromNode, tableRef as tableRefImpl } from "./frame.ts";
import { fromStandardSchemaSpec as fromStandardSchemaImpl } from "./from-standard-schema.ts";
import { loadExpr, loadPlan as loadPlanImpl } from "./load.ts";
import { toLocal as toLocalImpl } from "./local.ts";
import { createModel as createModelImpl, fromRequest as fromRequestImpl, rollup as rollupImpl, safeValidateRequest as safeValidateRequestImpl, semanticOverlay as semanticOverlayImpl, summarize as summarizeImpl, validateRequest as validateRequestImpl } from "./model.ts";
import { exact as exactImpl } from "./packs/exact.ts";
import { ts as tsImpl } from "./packs/ts.ts";
import { canonicalize as canonicalizeImpl, planHash as planHashImpl } from "./plan.ts";
import { parseSource as parseSourceImpl, toSource as toSourceImpl } from "./source.ts";
import { withTypeStandardSchemas } from "./standard-schema.ts";
import { takes } from "./takes.ts";
import { t as tImpl } from "./types.ts";
import { wireParams } from "./wire.ts";
import { externalTable as externalTableImpl } from "./external.ts";
import { cols as colsImpl } from "./cols.ts";
import { camelCasePlugin as camelCasePluginImpl, tenantRlsPlugin as tenantRlsPluginImpl } from "./plugins.ts";

export const t = /* @__PURE__ */ withTypeStandardSchemas(tImpl as unknown as Record<string, unknown>) as unknown as C.TypeSpecs;
export const tableRef = /* @__PURE__ */ takes("tableRef", "4 roles", tableRefImpl) as unknown as typeof C.tableRef;
export const count = /* @__PURE__ */ takes("count", 0, countImpl) as unknown as typeof C.count;
export const window = /* @__PURE__ */ takes("window", "1 by orderBy rows window preceding following on closed minPeriods support", windowSpec) as unknown as typeof C.window;
export const rowNumber = /* @__PURE__ */ takes("rowNumber", 1, (options?: unknown) => ranking("rowNumber", options)) as unknown as typeof C.rowNumber;
export const rank = /* @__PURE__ */ takes("rank", 1, (options?: unknown) => ranking("rank", options)) as unknown as typeof C.rank;
export const denseRank = /* @__PURE__ */ takes("denseRank", 1, (options?: unknown) => ranking("denseRank", options)) as unknown as typeof C.denseRank;
export const ntile = /* @__PURE__ */ takes("ntile", 2, (n: unknown, options?: unknown) => ranking("ntile", options, n)) as unknown as typeof C.ntile;
export const percentRank = /* @__PURE__ */ takes("percentRank", 1, (options?: unknown) => ranking("percentRank", options)) as unknown as typeof C.percentRank;
export const cumeDist = /* @__PURE__ */ takes("cumeDist", 1, (options?: unknown) => ranking("cumeDist", options)) as unknown as typeof C.cumeDist;
export const nthValue = /* @__PURE__ */ takes("nthValue", 3, nthValueImpl) as unknown as typeof C.nthValue;
export const windowFunnel = windowFunnelImpl as unknown as typeof C.windowFunnel;
export const coalesce = coalesceImpl as unknown as typeof C.coalesce;
export const greatest = greatestImpl as unknown as typeof C.greatest;
export const least = leastImpl as unknown as typeof C.least;
export const subquery = /* @__PURE__ */ takes("subquery", 1, subqueryImpl) as unknown as typeof C.subquery;
export const asc = /* @__PURE__ */ takes("asc", "2 nulls collate", ascSpec) as unknown as typeof C.asc;
export const desc = /* @__PURE__ */ takes("desc", "2 nulls collate", descSpec) as unknown as typeof C.desc;
export const param = paramImpl as unknown as C.ParamBuilder;
export const canonicalize = /* @__PURE__ */ takes("canonicalize", 1, canonicalizeImpl) as unknown as typeof C.canonicalize;
export const planHash = /* @__PURE__ */ takes("planHash", 1, planHashImpl) as unknown as typeof C.planHash;
export const loadPlan = /* @__PURE__ */ takes("loadPlan", "2 mode allowFunctions maxNodes maxDepth", loadPlanImpl) as unknown as typeof C.loadPlan;
export const catalog = /* @__PURE__ */ takes("catalog", "2 roles", catalogImpl) as unknown as typeof C.catalog;

export const lit = /* @__PURE__ */ takes("lit", 2, literal) as unknown as typeof C.lit;
export const ago = /* @__PURE__ */ takes("ago", 1, agoImpl) as unknown as typeof C.ago;
export const agoDate = /* @__PURE__ */ takes("agoDate", "2 tz", agoDateImpl) as unknown as typeof C.agoDate;
export const now = /* @__PURE__ */ takes("now", 0, nowImpl) as unknown as typeof C.now;
export const all = allImpl as unknown as typeof C.all;
export const any = anyImpl as unknown as typeof C.any;
export const concat = concatImpl as unknown as typeof C.concat;
export const concatWs = concatWsImpl as unknown as typeof C.concatWs;
export const when = /* @__PURE__ */ takes("when", 3, whenImpl) as unknown as typeof C.when;
export const dictGet = /* @__PURE__ */ takes("dictGet", "4 orNull default", dictGetImpl) as unknown as typeof C.dictGet;
export const geo = geoImpl as unknown as C.GeoBuilders;
export const law = lawImpl as unknown as typeof C.law;

/** The roles of a plan's output: the plan bound to the snapshot's tables, with the roles each has there (spec §8.1). */
export const rolesOf = /* @__PURE__ */ takes("rolesOf", 2, (plan: unknown, snapshot: unknown): unknown => (catalogImpl(snapshot) as { frame(plan: unknown): { roles(): unknown } }).frame(plan).roles()) as unknown as typeof C.rolesOf;
export const expr = formula as unknown as typeof C.expr;
export const where = whereFormula as unknown as typeof C.where;
/** `sql\`...\``: a raw fragment (§5.5). Opaque, and refused in safe mode (L11). */
export const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => rawSql(strings, values)) as unknown as typeof C.sql;
export const connect = /* @__PURE__ */ takes("connect", `2 ${CONNECT_URL_OPTS}`, connectImpl) as unknown as typeof C.connect;
export const connectFromEnv = /* @__PURE__ */ takes("connectFromEnv", `1 url ${CONNECT_URL_OPTS}`, connectFromEnvImpl) as unknown as typeof C.connectFromEnv;
/**
 * `fn.<name>` and `aggFn.<name>` (§5.5): any name that is a function name by its grammar is a property, and its call is a node.
 * Neither is thenable (L1), and both are quiet for symbols, so that a console can print them.
 */
const calls = <T>(aggregate: boolean): T =>
  new Proxy(Object.freeze(Object.create(null) as object), {
    has: (_, key) => typeof key === "string" && key !== "then",
    get: (_, key) => {
      if (typeof key === "symbol" || key === "then") return undefined;
      fnName(key);
      const call = (...args: unknown[]) => serverCall(key, args, aggregate);
      if (aggregate) {
        Object.defineProperty(call, "with", {
          value: (...params: unknown[]) => {
            if (params.length === 0) fail("E-TYPE", `aggFn.${key}.with() requires at least one parameter.`);
            const frozenParams = Object.freeze([...params]);
            return (...args: unknown[]) => serverCall(key, args, true, frozenParams);
          },
          enumerable: true,
        });
      }
      return Object.freeze(call);
    },
  }) as T;
export const fn = /* @__PURE__ */ calls<C.FnNamespace>(false);
export const aggFn = /* @__PURE__ */ calls<C.AggFnNamespace>(true);
/** The public constructors packs build on (spec §3.1 rule 8, §5.6; P2 #237). */
export const build: C.Builders = /* @__PURE__ */ Object.freeze({
  planOf: /* @__PURE__ */ takes("build.planOf", 1, (frame: unknown) => {
    if (!(frame instanceof Fr)) fail("E-TYPE", "build.planOf takes a Frame.");
    return frame.node;
  }) as unknown as C.Builders["planOf"],
  exprOf: /* @__PURE__ */ takes("build.exprOf", 1, (value: unknown) => {
    if (!(value instanceof Ex) || isDeferred(value)) fail("E-TYPE", "build.exprOf takes a bound expression or reduction.");
    return value.node;
  }) as unknown as C.Builders["exprOf"],
  frame: /* @__PURE__ */ takes("build.frame", 2, (node: unknown, like: unknown) => {
    if (!(like instanceof Fr)) fail("E-TYPE", "build.frame takes a Frame as its second argument.");
    return frameFromNode(node, like);
  }) as unknown as C.Builders["frame"],
  row: /* @__PURE__ */ takes("build.row", 2, (node: unknown, type: unknown) => new Ex(loadExpr(node), "row", typeSpec(type, "build.row").rt)) as unknown as C.Builders["row"],
  agg: /* @__PURE__ */ takes("build.agg", 2, (node: unknown, type: unknown) => new Ex(loadExpr(node), "agg", typeSpec(type, "build.agg").rt)) as unknown as C.Builders["agg"],
  ident: /* @__PURE__ */ takes("build.ident", 1, ident),
  fnName: /* @__PURE__ */ takes("build.fnName", 1, fnName),
});

// Folded everyday toolkit exports (decision 0097); pure and tree-shakeable when unused.
export const createModel = createModelImpl as unknown as typeof C.createModel;
export const summarize = summarizeImpl as unknown as typeof C.summarize;
export const rollup = rollupImpl as unknown as typeof C.rollup;
export const validateRequest = validateRequestImpl as unknown as typeof C.validateRequest;
export const safeValidateRequest = safeValidateRequestImpl as unknown as typeof C.safeValidateRequest;
export const fromRequest = fromRequestImpl as unknown as typeof C.fromRequest;
export const semanticOverlay = semanticOverlayImpl as unknown as typeof C.semanticOverlay;
export const toLocal = toLocalImpl as unknown as typeof C.toLocal;
export const toSource = toSourceImpl as unknown as typeof C.toSource;
export const parseSource = parseSourceImpl as unknown as typeof C.parseSource;
export const ts = tsImpl as unknown as typeof C.ts;
export const exact = exactImpl as unknown as typeof C.exact;
export const formatSql = /* @__PURE__ */ takes("formatSql", "2 indent inlineParams params", formatSqlImpl) as unknown as typeof C.formatSql;
export const encodeCursor = /* @__PURE__ */ takes("encodeCursor", 1, encodeCursorImpl) as unknown as typeof C.encodeCursor;
export const decodeCursor = /* @__PURE__ */ takes("decodeCursor", 1, decodeCursorImpl) as unknown as typeof C.decodeCursor;
export const fromStandardSchema = /* @__PURE__ */ takes("fromStandardSchema", "2 io objectsAsJson", fromStandardSchemaImpl) as unknown as typeof C.fromStandardSchema;
export const externalTable = /* @__PURE__ */ takes("externalTable", 4, externalTableImpl) as unknown as typeof C.externalTable;
export const cols = colsImpl as unknown as C.ColsNamespace;
export const camelCasePlugin = /* @__PURE__ */ takes("camelCasePlugin", "1 toResult toInput", camelCasePluginImpl) as unknown as typeof C.camelCasePlugin;
export const tenantRlsPlugin = /* @__PURE__ */ takes("tenantRlsPlugin", "1 column value exemptTables allowRawQuery", tenantRlsPluginImpl) as unknown as typeof C.tenantRlsPlugin;

export { ChdfError, wireParams };
export type * from "../spec/contracts.ts";
