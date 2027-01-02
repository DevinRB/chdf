// Pure-IR lineage, structural plan diffing, and ClickHouse-native table parity diffing
// (`@chdf/chdf/seal`; L8, L10, L13; ADR 0245).
//
// Imported ONLY by `src/seal.ts` (`@chdf/chdf/seal`) — never by `src/index.ts` or `src/sealed.ts`.
// Zero `node:*` imports, zero Arrow/Flechette imports; `lineageOf` and `planDiff` are 100% pure and synchronous (L10).

import type { AnyFrame, Plan as ContractPlan, PlanNode as ContractPlanNode, Transport } from "../spec/contracts.ts";
import { ident } from "./classify.ts";
import { applyConnectionFramePlugins, connectionTransport, hasStrictTenantRls } from "./connect.ts";
import { fail } from "./errors.ts";
import type { Node, SortKey } from "./expr.ts";
import { isFrame, sourceColsOf, type Fr } from "./frame.ts";
import { randomQueryId } from "./http-wire.ts";
import { inlineSqlParams } from "./mv.ts";
import { IR_VERSION, canonicalText, planHash, type Plan, type PlanNode } from "./plan.ts";
import { decodeRowBinaryRaw } from "./rowbinary.ts";
import { COMPILER_VERSION, quote, userName } from "./sql.ts";

// ---- Public Types ------------------------------------------------------------------------------

export type LineageInput = AnyFrame | ContractPlan | ContractPlanNode;

export interface LineageSource {
  readonly kind: "table" | "view" | "inline" | "rawQuery";
  readonly id: string;
  readonly database?: string;
  readonly table?: string;
  readonly final?: boolean;
  readonly columnsRead: readonly string[];
}

export interface ColumnProvenance {
  readonly source: string;
  readonly column: string;
  readonly transform?: string;
}

export interface LineageFilterRef {
  readonly stage: "filter" | "join" | "aggWhere";
  readonly columns: readonly { readonly source: string; readonly column: string }[];
  readonly expression: string;
}

export interface LineageJoinRef {
  readonly kind: "join" | "asofJoin";
  readonly how: string;
  readonly leftSources: readonly string[];
  readonly rightSources: readonly string[];
  readonly on: readonly string[];
  readonly time?: readonly [string, string];
  readonly hasWhere: boolean;
}

export interface LineageMeasureRef {
  readonly name: string;
  readonly kernels: readonly string[];
  readonly inputs: readonly ColumnProvenance[];
}

export interface LineageAggregationRef {
  readonly groupKeys: readonly string[];
  readonly bucketOn?: readonly { readonly source: string; readonly column: string }[];
  readonly measures: readonly LineageMeasureRef[];
  readonly modifier?: "rollup" | "cube";
}

export interface PlanLineage {
  readonly planHash: string;
  readonly tables: readonly LineageSource[];
  readonly columns: Readonly<Record<string, readonly ColumnProvenance[]>>;
  readonly filters: readonly LineageFilterRef[];
  readonly joins: readonly LineageJoinRef[];
  readonly aggregations: readonly LineageAggregationRef[];
  readonly hasRaw: boolean;
  readonly parameters: readonly string[];
}

export type PlanDiffClassification = "identical" | "non-breaking" | "breaking";

export interface ColumnTypeChange {
  readonly column: string;
  readonly before: string;
  readonly after: string;
}

export interface PlanDiffResult {
  readonly classification: PlanDiffClassification;
  readonly hashBefore: string;
  readonly hashAfter: string;
  readonly hashChanged: boolean;
  readonly addedColumns: readonly string[];
  readonly removedColumns: readonly string[];
  readonly changedTypes: readonly ColumnTypeChange[];
  readonly changedFilters: readonly string[];
  readonly changedJoins: readonly string[];
  readonly changedOrder: boolean;
  readonly orderBefore: readonly string[];
  readonly orderAfter: readonly string[];
  readonly changedSources: readonly string[];
  readonly sourcesBefore: readonly string[];
  readonly sourcesAfter: readonly string[];
  readonly summary: string;
}

export interface TableDiffOptions {
  readonly keys: readonly string[];
  readonly columns?: readonly string[];
  readonly sampleLimit?: number;
  readonly signal?: AbortSignal;
}

export interface TableDiffSample {
  readonly kind: "onlyInLeft" | "onlyInRight" | "valueDiff";
  readonly keys: Readonly<Record<string, unknown>>;
  readonly leftHash?: string;
  readonly rightHash?: string;
}

export interface TableDiffResult {
  readonly equal: boolean;
  readonly onlyInLeft: number;
  readonly onlyInRight: number;
  readonly valueDiffs: number;
  readonly rowCountLeft: number;
  readonly rowCountRight: number;
  readonly sql: string;
  readonly samples?: readonly TableDiffSample[];
}

export type TableDiffSide = AnyFrame | string;

export interface TableDiffConnection {
  queryAsync?(sql: string, opts?: { readonly format?: string }): Promise<unknown>;
  query?(sql: string, format?: string): unknown;
}

// ---- Helpers -----------------------------------------------------------------------------------

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface ExtractedInput {
  readonly plan: Plan;
  readonly frame?: Fr;
  readonly sourceCols: (node: PlanNode) => readonly string[] | undefined;
}

function isPlanWrapper(value: unknown): value is Plan {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Plan).irVersion === "string" &&
    typeof (value as Plan).root === "object" &&
    (value as Plan).root !== null &&
    typeof (value as Plan).root.kind === "string"
  );
}

function isPlanNode(value: unknown): value is PlanNode {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as PlanNode).kind === "string"
  );
}

const NO_SOURCE_COLS = (): undefined => undefined;

function extractInput(input: unknown, fnName: string): ExtractedInput {
  if (isFrame(input)) {
    const fr = input as Fr;
    const plan = fr.toIR();
    const lookup = sourceColsOf(fr);
    return {
      plan,
      frame: fr,
      sourceCols: (node: PlanNode) => lookup(node)?.map((c) => c.name),
    };
  }
  if (isPlanWrapper(input)) {
    return { plan: input, sourceCols: NO_SOURCE_COLS };
  }
  if (isPlanNode(input)) {
    return { plan: Object.freeze({ irVersion: IR_VERSION, root: input }), sourceCols: NO_SOURCE_COLS };
  }
  return fail("E-TYPE", `${fnName}() requires a Frame, Plan, or PlanNode.`);
}

function dedupeProvenance(entries: readonly ColumnProvenance[]): readonly ColumnProvenance[] {
  const seen = new Set<string>();
  const out: ColumnProvenance[] = [];
  for (const e of entries) {
    const key = `${e.source}\0${e.column}\0${e.transform ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(Object.freeze(e.transform !== undefined ? { source: e.source, column: e.column, transform: e.transform } : { source: e.source, column: e.column }));
  }
  out.sort((a, b) => cmpStr(a.source, b.source) || cmpStr(a.column, b.column) || cmpStr(a.transform ?? "", b.transform ?? ""));
  return Object.freeze(out);
}

function withTransform(entries: readonly ColumnProvenance[], transform: string): ColumnProvenance[] {
  return entries.map((e) => ({
    source: e.source,
    column: e.column,
    transform: e.transform ? `${transform}(${e.transform})` : transform,
  }));
}

function baseColsOf(entries: readonly ColumnProvenance[]): readonly { readonly source: string; readonly column: string }[] {
  const seen = new Set<string>();
  const out: { readonly source: string; readonly column: string }[] = [];
  for (const e of entries) {
    const k = `${e.source}\0${e.column}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(Object.freeze({ source: e.source, column: e.column }));
  }
  out.sort((a, b) => cmpStr(a.source, b.source) || cmpStr(a.column, b.column));
  return Object.freeze(out);
}

function formatExprCompact(node: Node): string {
  switch (node.kind) {
    case "col": return node.side ? `${node.side}.${node.name}` : node.name;
    case "param": return `param(${JSON.stringify(node.name)})`;
    case "lit": return String(node.value);
    case "var": return node.name;
    case "unary": return `${node.op}(${formatExprCompact(node.arg)})`;
    case "bin": return `(${formatExprCompact(node.lhs)} ${node.op} ${formatExprCompact(node.rhs)})`;
    case "cast": return `cast(${formatExprCompact(node.arg)}, ${node.to})`;
    case "as": return `as(${formatExprCompact(node.arg)}, ${node.type})`;
    case "agg": return `${node.kernel}(${node.args.map(formatExprCompact).join(", ")})`;
    case "builtin": return `${node.name}(${node.args.map(formatExprCompact).join(", ")})`;
    default: return canonicalText(node);
  }
}

interface SourceAcc {
  readonly kind: LineageSource["kind"];
  readonly id: string;
  readonly database?: string;
  readonly table?: string;
  readonly final?: boolean;
  readonly columnsRead: Set<string>;
}

interface LineageState {
  readonly sources: Map<string, SourceAcc>;
  readonly filters: LineageFilterRef[];
  readonly joins: LineageJoinRef[];
  readonly aggregations: LineageAggregationRef[];
  readonly parameters: Set<string>;
  hasRaw: boolean;
}

interface NodeResult {
  readonly env: Map<string, ColumnProvenance[]>;
  readonly sourceIds: Set<string>;
  readonly fallbackSourceId?: string;
}

// ---- lineageOf() -------------------------------------------------------------------------------

/**
 * Pure static lineage pass over a `Frame`, `Plan`, or `PlanNode` IR (`@chdf/chdf/seal`, L10, ADR 0245).
 * Returns exact table dependencies, column-level provenance, filters, joins, aggregations, parameters, and `planHash`.
 */
export function lineageOf(frameOrIr: LineageInput): PlanLineage {
  const { plan, sourceCols } = extractInput(frameOrIr, "lineageOf");
  const state: LineageState = {
    sources: new Map(),
    filters: [],
    joins: [],
    aggregations: [],
    parameters: new Set(),
    hasRaw: false,
  };

  const ensureSource = (
    id: string,
    info: { readonly kind: LineageSource["kind"]; readonly database?: string; readonly table?: string; readonly final?: boolean },
  ): SourceAcc => {
    let acc = state.sources.get(id);
    if (!acc) {
      acc = {
        kind: info.kind,
        id,
        ...(info.database !== undefined ? { database: info.database } : {}),
        ...(info.table !== undefined ? { table: info.table } : {}),
        ...(info.final !== undefined ? { final: info.final } : {}),
        columnsRead: new Set(),
      };
      state.sources.set(id, acc);
    }
    return acc;
  };

  const markRead = (entries: readonly ColumnProvenance[]): void => {
    for (const e of entries) {
      state.sources.get(e.source)?.columnsRead.add(e.column);
    }
  };

  const resolveCol = (name: string, env: ReadonlyMap<string, ColumnProvenance[]>, fallbackSourceId?: string): ColumnProvenance[] => {
    const known = env.get(name);
    if (known && known.length > 0) {
      markRead(known);
      return [...known];
    }
    if (fallbackSourceId) {
      state.sources.get(fallbackSourceId)?.columnsRead.add(name);
      return [{ source: fallbackSourceId, column: name }];
    }
    return [{ source: "unknown", column: name }];
  };

  const resolveSortKeys = (
    keys: readonly SortKey[],
    env: ReadonlyMap<string, ColumnProvenance[]>,
    fallbackSourceId: string | undefined,
    boundVars: ReadonlySet<string>,
    kernels: Set<string>,
  ): ColumnProvenance[] => {
    const out: ColumnProvenance[] = [];
    for (const k of keys) out.push(...resolveExpr(k.expr, env, fallbackSourceId, boundVars, kernels));
    return out;
  };

  const resolveExpr = (
    node: Node,
    env: ReadonlyMap<string, ColumnProvenance[]>,
    fallbackSourceId: string | undefined,
    boundVars: ReadonlySet<string>,
    kernels: Set<string>,
    sideEnvs?: { readonly left: ReadonlyMap<string, ColumnProvenance[]>; readonly right: ReadonlyMap<string, ColumnProvenance[]>; readonly leftFb?: string; readonly rightFb?: string },
  ): ColumnProvenance[] => {
    switch (node.kind) {
      case "col":
        if (node.side === "left" && sideEnvs) return resolveCol(node.name, sideEnvs.left, sideEnvs.leftFb);
        if (node.side === "right" && sideEnvs) return resolveCol(node.name, sideEnvs.right, sideEnvs.rightFb);
        return resolveCol(node.name, env, fallbackSourceId);
      case "param":
        state.parameters.add(node.name);
        return [];
      case "lit":
      case "relativeTime":
        return [];
      case "var":
        return boundVars.has(node.name) ? [] : resolveCol(node.name, env, fallbackSourceId);
      case "unary":
        return withTransform(resolveExpr(node.arg, env, fallbackSourceId, boundVars, kernels, sideEnvs), node.op.toLowerCase());
      case "bin":
        return withTransform(
          [
            ...resolveExpr(node.lhs, env, fallbackSourceId, boundVars, kernels, sideEnvs),
            ...resolveExpr(node.rhs, env, fallbackSourceId, boundVars, kernels, sideEnvs),
          ],
          node.op.toLowerCase(),
        );
      case "decimalDiv":
        return withTransform(
          [
            ...resolveExpr(node.num, env, fallbackSourceId, boundVars, kernels, sideEnvs),
            ...resolveExpr(node.den, env, fallbackSourceId, boundVars, kernels, sideEnvs),
          ],
          "div",
        );
      case "cast":
        return withTransform(resolveExpr(node.arg, env, fallbackSourceId, boundVars, kernels, sideEnvs), `cast:${node.to}`);
      case "as":
        return withTransform(resolveExpr(node.arg, env, fallbackSourceId, boundVars, kernels, sideEnvs), `as:${node.type}`);
      case "case": {
        const parts: ColumnProvenance[] = [];
        for (const [w, th] of node.branches) {
          parts.push(...resolveExpr(w, env, fallbackSourceId, boundVars, kernels, sideEnvs));
          parts.push(...resolveExpr(th, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        }
        if (node.otherwise) parts.push(...resolveExpr(node.otherwise, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        return withTransform(parts, "case");
      }
      case "in": {
        const parts = [...resolveExpr(node.arg, env, fallbackSourceId, boundVars, kernels, sideEnvs)];
        for (const v of node.values) parts.push(...resolveExpr(v, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        return withTransform(parts, "in");
      }
      case "at":
        return withTransform(
          [
            ...resolveExpr(node.base, env, fallbackSourceId, boundVars, kernels, sideEnvs),
            ...resolveExpr(node.key, env, fallbackSourceId, boundVars, kernels, sideEnvs),
          ],
          "at",
        );
      case "builtin": {
        const parts: ColumnProvenance[] = [];
        for (const a of node.args) parts.push(...resolveExpr(a, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        return withTransform(parts, node.name);
      }
      case "dictGet": {
        const parts: ColumnProvenance[] = [];
        for (const k of node.keys) parts.push(...resolveExpr(k, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        if (node.default) parts.push(...resolveExpr(node.default, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        return withTransform(parts, `dictGet:${node.dictionary}.${node.attribute}`);
      }
      case "geo": {
        const parts: ColumnProvenance[] = [];
        for (const a of node.args) parts.push(...resolveExpr(a, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        return withTransform(parts, `geo.${node.op}`);
      }
      case "lambda": {
        const nextVars = new Set(boundVars);
        for (const p of node.params) nextVars.add(p);
        return resolveExpr(node.body, env, fallbackSourceId, nextVars, kernels, sideEnvs);
      }
      case "agg": {
        kernels.add(node.kernel);
        const parts: ColumnProvenance[] = [];
        for (const a of node.args) parts.push(...resolveExpr(a, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        if (node.where) {
          const wRefs = resolveExpr(node.where, env, fallbackSourceId, boundVars, kernels, sideEnvs);
          state.filters.push(Object.freeze({
            stage: "aggWhere",
            columns: baseColsOf(wRefs),
            expression: formatExprCompact(node.where),
          }));
          parts.push(...wRefs);
        }
        if (node.options.orderBy) {
          parts.push(...resolveSortKeys(node.options.orderBy, env, fallbackSourceId, boundVars, kernels));
        }
        return withTransform(parts, node.kernel);
      }
      case "window": {
        const parts = [...resolveExpr(node.body, env, fallbackSourceId, boundVars, kernels, sideEnvs)];
        for (const b of node.scope.by) parts.push(...resolveExpr(b, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        if (node.scope.kind === "roll") {
          if (node.scope.frame.kind === "time") {
            parts.push(...resolveExpr(node.scope.frame.on, env, fallbackSourceId, boundVars, kernels, sideEnvs));
          } else {
            parts.push(...resolveSortKeys(node.scope.frame.orderBy, env, fallbackSourceId, boundVars, kernels));
          }
        } else if (node.scope.kind === "cum") {
          parts.push(...resolveSortKeys(node.scope.orderBy, env, fallbackSourceId, boundVars, kernels));
        }
        return withTransform(parts, `window:${node.scope.kind}`);
      }
      case "shift": {
        const parts = [...resolveExpr(node.arg, env, fallbackSourceId, boundVars, kernels, sideEnvs)];
        for (const b of node.by) parts.push(...resolveExpr(b, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        parts.push(...resolveSortKeys(node.orderBy, env, fallbackSourceId, boundVars, kernels));
        return withTransform(parts, "shift");
      }
      case "call":
      case "aggCall": {
        if (node.kind === "aggCall") kernels.add(node.fn);
        const parts: ColumnProvenance[] = [];
        for (const p of node.params) parts.push(...resolveExpr(p, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        for (const a of node.args) parts.push(...resolveExpr(a, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        return withTransform(parts, `${node.kind}:${node.fn}`);
      }
      case "raw": {
        state.hasRaw = true;
        const parts: ColumnProvenance[] = [];
        for (const part of node.parts) {
          if (typeof part !== "string") parts.push(...resolveExpr(part, env, fallbackSourceId, boundVars, kernels, sideEnvs));
        }
        return withTransform(parts, "raw");
      }
      case "subquery": {
        const sub = walk(node.plan);
        const all: ColumnProvenance[] = [];
        for (const vals of sub.env.values()) all.push(...vals);
        return withTransform(all, "subquery");
      }
      case "inSubquery": {
        const argRefs = resolveExpr(node.arg, env, fallbackSourceId, boundVars, kernels, sideEnvs);
        const sub = walk(node.plan);
        const subRefs: ColumnProvenance[] = [];
        for (const vals of sub.env.values()) subRefs.push(...vals);
        return withTransform([...argRefs, ...subRefs], "inSubquery");
      }
    }
  };

  const cloneEnv = (env: ReadonlyMap<string, ColumnProvenance[]>): Map<string, ColumnProvenance[]> => {
    const out = new Map<string, ColumnProvenance[]>();
    for (const [k, v] of env) out.set(k, [...v]);
    return out;
  };

  const emptyVars = new Set<string>();
  const emptyKernels = new Set<string>();

  const walk = (node: PlanNode): NodeResult => {
    switch (node.kind) {
      case "scan": {
        const id = `${node.database}.${node.table}`;
        ensureSource(id, { kind: "table", database: node.database, table: node.table, final: node.final });
        const env = new Map<string, ColumnProvenance[]>();
        const known = sourceCols(node);
        if (known) {
          for (const colName of known) env.set(colName, [{ source: id, column: colName }]);
        }
        return { env, sourceIds: new Set([id]), fallbackSourceId: id };
      }
      case "view": {
        const id = `view:${node.database}.${node.name}`;
        ensureSource(id, { kind: "view", database: node.database, table: node.name });
        const env = new Map<string, ColumnProvenance[]>();
        for (const [, argNode] of node.args) {
          resolveExpr(argNode, env, id, emptyVars, emptyKernels);
        }
        return { env, sourceIds: new Set([id]), fallbackSourceId: id };
      }
      case "inline": {
        const id = `inline:${node.param}`;
        ensureSource(id, { kind: "inline" });
        const env = new Map<string, ColumnProvenance[]>();
        for (const [colName] of node.columns) {
          env.set(colName, [{ source: id, column: colName }]);
        }
        return { env, sourceIds: new Set([id]), fallbackSourceId: id };
      }
      case "rawQuery": {
        state.hasRaw = true;
        const id = "rawQuery";
        ensureSource(id, { kind: "rawQuery" });
        const env = new Map<string, ColumnProvenance[]>();
        for (const part of node.parts) {
          if (typeof part !== "string") resolveExpr(part, env, id, emptyVars, emptyKernels);
        }
        return { env, sourceIds: new Set([id]), fallbackSourceId: id };
      }
      case "filter": {
        const src = walk(node.source);
        for (const pred of node.predicates) {
          const refs = resolveExpr(pred, src.env, src.fallbackSourceId, emptyVars, new Set());
          state.filters.push(Object.freeze({
            stage: "filter",
            columns: baseColsOf(refs),
            expression: formatExprCompact(pred),
          }));
        }
        return src;
      }
      case "project": {
        const src = walk(node.source);
        const env = node.mode === "assign" ? cloneEnv(src.env) : new Map<string, ColumnProvenance[]>();
        for (const [name, expr] of node.exprs) {
          const refs = resolveExpr(expr, src.env, src.fallbackSourceId, emptyVars, new Set());
          env.set(name, refs);
        }
        return { env, sourceIds: src.sourceIds, fallbackSourceId: node.mode === "assign" ? src.fallbackSourceId : undefined };
      }
      case "drop": {
        const src = walk(node.source);
        const env = cloneEnv(src.env);
        for (const n of node.names) env.delete(n);
        return { env, sourceIds: src.sourceIds, fallbackSourceId: src.fallbackSourceId };
      }
      case "rename": {
        const src = walk(node.source);
        const env = cloneEnv(src.env);
        const staged: { readonly from: string; readonly to: string; readonly prov: ColumnProvenance[] }[] = [];
        for (const [from, to] of node.pairs) {
          staged.push({ from, to, prov: withTransform(resolveCol(from, src.env, src.fallbackSourceId), "rename") });
        }
        for (const { from } of staged) env.delete(from);
        for (const { to, prov } of staged) env.set(to, prov);
        return { env, sourceIds: src.sourceIds, fallbackSourceId: src.fallbackSourceId };
      }
      case "aggregate": {
        const src = walk(node.source);
        const env = new Map<string, ColumnProvenance[]>();
        let bucketOn: readonly { readonly source: string; readonly column: string }[] | undefined;
        if (node.bucket) {
          const bRefs = resolveExpr(node.bucket.on, src.env, src.fallbackSourceId, emptyVars, new Set());
          bucketOn = baseColsOf(bRefs);
          const bName = node.bucket.on.kind === "col" ? node.bucket.on.name : "_bucket";
          env.set(bName, withTransform(bRefs, "bucket"));
        }
        const groupKeys: string[] = [];
        for (const [kName, kExpr] of node.keys) {
          groupKeys.push(kName);
          env.set(kName, resolveExpr(kExpr, src.env, src.fallbackSourceId, emptyVars, new Set()));
        }
        const measures: LineageMeasureRef[] = [];
        for (const [mName, mExpr] of node.measures) {
          const kernels = new Set<string>();
          const refs = resolveExpr(mExpr, src.env, src.fallbackSourceId, emptyVars, kernels);
          env.set(mName, refs);
          measures.push(Object.freeze({
            name: mName,
            kernels: Object.freeze([...kernels].sort(cmpStr)),
            inputs: dedupeProvenance(refs),
          }));
        }
        state.aggregations.push(Object.freeze({
          groupKeys: Object.freeze(groupKeys),
          ...(bucketOn ? { bucketOn } : {}),
          measures: Object.freeze(measures),
          ...(node.modifier ? { modifier: node.modifier } : {}),
        }));
        return { env, sourceIds: src.sourceIds };
      }
      case "distinct":
      case "limit":
      case "annotate":
      case "expect":
        return walk(node.source);
      case "sort": {
        const src = walk(node.source);
        resolveSortKeys(node.keys, src.env, src.fallbackSourceId, emptyVars, new Set());
        return src;
      }
      case "limitBy": {
        const src = walk(node.source);
        for (const colName of node.by) resolveCol(colName, src.env, src.fallbackSourceId);
        return src;
      }
      case "latestBy": {
        const src = walk(node.source);
        for (const k of node.key) resolveExpr(k, src.env, src.fallbackSourceId, emptyVars, new Set());
        resolveSortKeys(node.orderBy, src.env, src.fallbackSourceId, emptyVars, new Set());
        return src;
      }
      case "explode": {
        const src = walk(node.source);
        const env = cloneEnv(src.env);
        env.set(node.as, withTransform(resolveCol(node.column, src.env, src.fallbackSourceId), "explode"));
        return { env, sourceIds: src.sourceIds, fallbackSourceId: src.fallbackSourceId };
      }
      case "unpivot": {
        const src = walk(node.source);
        const env = cloneEnv(src.env);
        const vals: ColumnProvenance[] = [];
        for (const c of node.columns) {
          vals.push(...resolveCol(c, src.env, src.fallbackSourceId));
          env.delete(c);
        }
        env.set(node.nameAs, []);
        env.set(node.valueAs, withTransform(vals, "unpivot"));
        return { env, sourceIds: src.sourceIds, fallbackSourceId: src.fallbackSourceId };
      }
      case "join": {
        const left = walk(node.left);
        const right = walk(node.right);
        const onSet = new Set(node.on);
        for (const k of node.on) {
          resolveCol(k, left.env, left.fallbackSourceId);
          resolveCol(k, right.env, right.fallbackSourceId);
        }
        const knownAtProv = node.knownAt
          ? [
              node.knownAt[0],
              resolveCol(node.knownAt[0], left.env, left.fallbackSourceId),
              resolveCol(node.knownAt[1], right.env, right.fallbackSourceId),
            ] as const
          : undefined;
        const recordedAtProv = node.recordedAt
          ? [
              node.recordedAt[0],
              resolveCol(node.recordedAt[0], left.env, left.fallbackSourceId),
              resolveCol(node.recordedAt[1], right.env, right.fallbackSourceId),
            ] as const
          : undefined;
        for (const pred of node.where) {
          const refs = resolveExpr(pred, left.env, left.fallbackSourceId, emptyVars, new Set(), {
            left: left.env,
            right: right.env,
            leftFb: left.fallbackSourceId,
            rightFb: right.fallbackSourceId,
          });
          state.filters.push(Object.freeze({
            stage: "join",
            columns: baseColsOf(refs),
            expression: formatExprCompact(pred),
          }));
        }
        state.joins.push(Object.freeze({
          kind: "join",
          how: node.how,
          leftSources: Object.freeze([...left.sourceIds].sort(cmpStr)),
          rightSources: Object.freeze([...right.sourceIds].sort(cmpStr)),
          on: Object.freeze([...node.on]),
          hasWhere: node.where.length > 0,
        }));
        const sourceIds = new Set([...left.sourceIds, ...right.sourceIds]);
        if (node.how === "semi" || node.how === "anti") {
          return { env: cloneEnv(left.env), sourceIds, fallbackSourceId: left.fallbackSourceId };
        }
        const env = cloneEnv(left.env);
        for (const [colName, prov] of right.env) {
          if (onSet.has(colName)) {
            if (node.how === "full") {
              env.set(colName, [...(env.get(colName) ?? []), ...prov]);
            }
            continue;
          }
          const targetName = env.has(colName) ? `${colName}${node.rightSuffix}` : colName;
          env.set(targetName, [...prov]);
        }
        if (knownAtProv) {
          const [lCol, lProv, rProv] = knownAtProv;
          env.set(lCol, [...(env.get(lCol) ?? lProv), ...rProv]);
        }
        if (recordedAtProv) {
          const [lCol, lProv, rProv] = recordedAtProv;
          env.set(lCol, [...(env.get(lCol) ?? lProv), ...rProv]);
        }
        return { env, sourceIds };
      }
      case "asofJoin": {
        const left = walk(node.left);
        const right = walk(node.right);
        const onSet = new Set(node.on);
        for (const k of node.on) {
          resolveCol(k, left.env, left.fallbackSourceId);
          resolveCol(k, right.env, right.fallbackSourceId);
        }
        const leftTimeProv = resolveCol(node.time[0], left.env, left.fallbackSourceId);
        const rightTimeProv = resolveCol(node.time[1], right.env, right.fallbackSourceId);
        if (node.recordedAt) {
          resolveCol(node.recordedAt.right, right.env, right.fallbackSourceId);
          if ("left" in node.recordedAt) {
            resolveCol(node.recordedAt.left, left.env, left.fallbackSourceId);
          } else {
            resolveExpr(node.recordedAt.cutoff, left.env, left.fallbackSourceId, emptyVars, new Set());
          }
        }
        if (node.tieBreak !== "unique") {
          resolveSortKeys(node.tieBreak, right.env, right.fallbackSourceId, emptyVars, new Set());
        }
        let validateProv: ColumnProvenance[] | undefined;
        if (node.validate) {
          const validRefs = resolveExpr(node.validate.valid, left.env, left.fallbackSourceId, emptyVars, new Set(), {
            left: left.env,
            right: right.env,
            leftFb: left.fallbackSourceId,
            rightFb: right.fallbackSourceId,
          });
          validateProv = withTransform([...leftTimeProv, ...rightTimeProv, ...validRefs], "asofValidate");
        }
        state.joins.push(Object.freeze({
          kind: "asofJoin",
          how: node.how,
          leftSources: Object.freeze([...left.sourceIds].sort(cmpStr)),
          rightSources: Object.freeze([...right.sourceIds].sort(cmpStr)),
          on: Object.freeze([...node.on]),
          time: Object.freeze([node.time[0], node.time[1]] as const),
          hasWhere: false,
        }));
        const env = cloneEnv(left.env);
        for (const [colName, prov] of right.env) {
          if (onSet.has(colName)) continue;
          const targetName = env.has(colName) ? `${colName}${node.rightSuffix}` : colName;
          env.set(targetName, [...prov]);
        }
        if (node.validate) {
          env.set(node.validate.statusAs, validateProv!);
        }
        return { env, sourceIds: new Set([...left.sourceIds, ...right.sourceIds]) };
      }
      case "union": {
        const parts = node.inputs.map(walk);
        const env = new Map<string, ColumnProvenance[]>();
        const sourceIds = new Set<string>();
        for (const part of parts) {
          for (const id of part.sourceIds) sourceIds.add(id);
        }
        if (node.byName) {
          for (const part of parts) {
            for (const [colName, prov] of part.env) {
              const cur = env.get(colName) ?? [];
              cur.push(...prov);
              env.set(colName, cur);
            }
          }
        } else {
          // Positional union: output column names come from parts[0]; align each branch by column position.
          const firstNames = [...(parts[0]?.env.keys() ?? [])];
          for (const part of parts) {
            const entries = [...part.env.entries()];
            for (let i = 0; i < entries.length; i++) {
              const outName = i < firstNames.length ? firstNames[i]! : entries[i]![0];
              const cur = env.get(outName) ?? [];
              cur.push(...entries[i]![1]);
              env.set(outName, cur);
            }
          }
        }
        return { env, sourceIds };
      }
    }
  };

  const result = walk(plan.root);
  const tables: LineageSource[] = [...state.sources.values()]
    .sort((a, b) => cmpStr(a.id, b.id))
    .map((s) => Object.freeze({
      kind: s.kind,
      id: s.id,
      ...(s.database !== undefined ? { database: s.database } : {}),
      ...(s.table !== undefined ? { table: s.table } : {}),
      ...(s.final !== undefined ? { final: s.final } : {}),
      columnsRead: Object.freeze([...s.columnsRead].sort(cmpStr)),
    }));

  const columns: Record<string, readonly ColumnProvenance[]> = {};
  for (const colName of [...result.env.keys()].sort(cmpStr)) {
    columns[colName] = dedupeProvenance(result.env.get(colName)!);
  }

  return Object.freeze({
    planHash: planHash(plan),
    tables: Object.freeze(tables),
    columns: Object.freeze(columns),
    filters: Object.freeze(state.filters),
    joins: Object.freeze(state.joins),
    aggregations: Object.freeze(state.aggregations),
    hasRaw: state.hasRaw,
    parameters: Object.freeze([...state.parameters].sort(cmpStr)),
  });
}

// ---- planDiff() --------------------------------------------------------------------------------

function outputSchemaOf(extracted: ExtractedInput, lineage: PlanLineage): Map<string, string> {
  const map = new Map<string, string>();
  if (extracted.frame) {
    const idSchemes = new Map<string, string>();
    for (const [col, spec] of extracted.frame.roles().roles.identifiers ?? []) {
      if ("scheme" in spec && typeof spec.scheme === "string") idSchemes.set(col, spec.scheme);
    }
    for (const c of extracted.frame.cols) {
      const base = c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text;
      if (c.rt.kind === "h3") {
        map.set(c.name, c.rt.nullable ? "Nullable(H3Index)" : "H3Index");
      } else {
        const brand = c.rt.brand ?? idSchemes.get(c.name);
        map.set(c.name, brand ? `${base}[brand=${brand}]` : base);
      }
    }
    return map;
  }
  for (const colName of Object.keys(lineage.columns)) {
    map.set(colName, "unknown");
  }
  return map;
}

function topSortOrder(root: PlanNode): readonly string[] {
  let cur: PlanNode | undefined = root;
  while (cur) {
    if (cur.kind === "sort") {
      return Object.freeze(
        cur.keys.map((k) => `${formatExprCompact(k.expr)} ${k.dir} nulls ${k.nulls}${k.collate !== undefined ? ` collate ${k.collate}` : ""}`),
      );
    }
    if (cur.kind === "limit" || cur.kind === "annotate" || cur.kind === "expect") {
      cur = cur.source;
      continue;
    }
    break;
  }
  return Object.freeze([]);
}

function diffMultiset(before: readonly string[], after: readonly string[]): readonly string[] {
  const counts = new Map<string, number>();
  for (const b of before) counts.set(b, (counts.get(b) ?? 0) + 1);
  for (const a of after) counts.set(a, (counts.get(a) ?? 0) - 1);
  const out: string[] = [];
  for (const [item, delta] of [...counts.entries()].sort(([a], [b]) => cmpStr(a, b))) {
    if (delta > 0) for (let i = 0; i < delta; i++) out.push(`- ${item}`);
    else if (delta < 0) for (let i = 0; i < -delta; i++) out.push(`+ ${item}`);
  }
  return Object.freeze(out);
}

/**
 * Pure structural diff between two `Frame`, `Plan`, or `PlanNode` IRs (`@chdf/chdf/seal`, L10, ADR 0245).
 * Classifies changes as `"identical"`, `"non-breaking"`, or `"breaking"` (removed columns or changed column types).
 */
export function planDiff(before: LineageInput, after: LineageInput): PlanDiffResult {
  const extA = extractInput(before, "planDiff");
  const extB = extractInput(after, "planDiff");
  const linA = lineageOf(before);
  const linB = lineageOf(after);
  const hashBefore = linA.planHash;
  const hashAfter = linB.planHash;
  const hashChanged = hashBefore !== hashAfter;

  const schemaA = outputSchemaOf(extA, linA);
  const schemaB = outputSchemaOf(extB, linB);
  const addedColumns = [...schemaB.keys()].filter((c) => !schemaA.has(c)).sort(cmpStr);
  const removedColumns = [...schemaA.keys()].filter((c) => !schemaB.has(c)).sort(cmpStr);
  const changedTypes: ColumnTypeChange[] = [];
  for (const col of [...schemaA.keys()].sort(cmpStr)) {
    const tA = schemaA.get(col)!;
    const tB = schemaB.get(col);
    if (tB === undefined || tA === "unknown" || tB === "unknown") continue;
    if (tA !== tB) changedTypes.push(Object.freeze({ column: col, before: tA, after: tB }));
  }

  const filtersA = linA.filters.map((f) => `${f.stage}: ${f.expression}`);
  const filtersB = linB.filters.map((f) => `${f.stage}: ${f.expression}`);
  const changedFilters = diffMultiset(filtersA, filtersB);

  const fmtJoin = (j: LineageJoinRef): string =>
    `${j.kind} ${j.how} [${j.leftSources.join(",")}] x [${j.rightSources.join(",")}] on [${j.on.join(",")}]${j.time ? ` time [${j.time[0]},${j.time[1]}]` : ""}`;
  const changedJoins = diffMultiset(linA.joins.map(fmtJoin), linB.joins.map(fmtJoin));

  const orderBefore = topSortOrder(extA.plan.root);
  const orderAfter = topSortOrder(extB.plan.root);
  const changedOrder = canonicalText(orderBefore) !== canonicalText(orderAfter);

  const sourcesBefore = linA.tables.map((t) => t.id);
  const sourcesAfter = linB.tables.map((t) => t.id);
  const changedSources = diffMultiset(sourcesBefore, sourcesAfter);

  let classification: PlanDiffClassification;
  if (removedColumns.length > 0 || changedTypes.length > 0) {
    classification = "breaking";
  } else if (!hashChanged && addedColumns.length === 0) {
    classification = "identical";
  } else {
    classification = "non-breaking";
  }

  const summaryParts: string[] = [];
  if (removedColumns.length) summaryParts.push(`removed ${removedColumns.length} column(s)`);
  if (changedTypes.length) summaryParts.push(`changed ${changedTypes.length} column type(s)`);
  if (addedColumns.length) summaryParts.push(`added ${addedColumns.length} column(s)`);
  if (changedFilters.length) summaryParts.push(`modified ${changedFilters.length} filter clause(s)`);
  if (changedJoins.length) summaryParts.push(`modified ${changedJoins.length} join clause(s)`);
  if (changedOrder) summaryParts.push("changed sort order");
  if (changedSources.length) summaryParts.push(`modified ${changedSources.length} source(s)`);
  const summary = classification === "identical"
    ? "Plans are identical."
    : summaryParts.length > 0
      ? `${classification}: ${summaryParts.join(", ")}.`
      : `${classification}: plan hash changed.`;

  return Object.freeze({
    classification,
    hashBefore,
    hashAfter,
    hashChanged,
    addedColumns: Object.freeze(addedColumns),
    removedColumns: Object.freeze(removedColumns),
    changedTypes: Object.freeze(changedTypes),
    changedFilters,
    changedJoins,
    changedOrder,
    orderBefore,
    orderAfter,
    changedSources,
    sourcesBefore: Object.freeze(sourcesBefore),
    sourcesAfter: Object.freeze(sourcesAfter),
    summary,
  });
}

// ---- tableDiff() -------------------------------------------------------------------------------

function isTransportLike(v: unknown): v is Transport {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as { execute?: unknown }).execute === "function" &&
    typeof (v as { probe?: unknown }).probe === "function"
  );
}

async function readAllBytes(batches: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of batches) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function runDiffQueryRows(
  conn: unknown,
  sql: string,
  params: readonly { readonly name: string; readonly type: string; readonly value: unknown }[] = [],
  signal?: AbortSignal,
): Promise<Record<string, unknown>[]> {
  if (conn === null || typeof conn !== "object") {
    fail("E-CAPABILITY", "tableDiff() requires a live Connection, Transport, or queryable session.");
  }
  const transport = isTransportLike(conn) ? conn : connectionTransport(conn);
  if (transport) {
    const trimmed = sql.replace(/;\s*$/, "");
    const wireSql = `${trimmed} FORMAT RowBinaryWithNamesAndTypes`;
    const resp = await transport.execute({
      queryId: randomQueryId("chdf-diff"),
      small: true,
      ...(signal ? { signal } : {}),
      query: {
        sql: trimmed,
        wireSql,
        params,
        unbound: [],
        schema: [],
        codec: "row_binary",
        settings: [],
        planHash: "tableDiff",
        compilerVersion: COMPILER_VERSION,
        irVersion: IR_VERSION,
        opaque: [],
        map: [],
        relative: [],
        checks: [],
        ledger: { laws: [], entries: [] },
        format: () => trimmed,
      } as never,
    });
    const decoded = decodeRowBinaryRaw(await readAllBytes(resp.batches));
    const rows: Record<string, unknown>[] = new Array(decoded.rows);
    for (let r = 0; r < decoded.rows; r++) {
      const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const col of decoded.columns) obj[col.info.name] = col.readValue(r);
      rows[r] = obj;
    }
    return rows;
  }
  const obj = conn as TableDiffConnection;
  const finalSql = params.length > 0 ? inlineSqlParams(sql, params as never) : sql;
  const extractRows = async (res: unknown): Promise<Record<string, unknown>[] | undefined> => {
    let val: unknown = res;
    if (val !== null && typeof val === "object") {
      const maybe = val as { json?: unknown; text?: unknown };
      if (typeof maybe.json === "function") val = await (maybe.json as () => unknown)();
      else if (typeof maybe.text === "function") val = await (maybe.text as () => unknown)();
    }
    if (typeof val === "string") {
      if (val.trim().length === 0) return [];
      return ((JSON.parse(val) as { data?: Record<string, unknown>[] }).data) ?? [];
    }
    if (val && typeof val === "object" && "data" in val && Array.isArray((val as { data?: unknown }).data)) {
      return (val as { data: Record<string, unknown>[] }).data;
    }
    if (Array.isArray(val)) return val as Record<string, unknown>[];
    return undefined;
  };
  if (typeof obj.queryAsync === "function") {
    const rows = await extractRows(await obj.queryAsync(finalSql, { format: "JSON" }));
    if (rows !== undefined) return rows;
  }
  if (typeof obj.query === "function") {
    const rows = await extractRows(await obj.query(finalSql, "JSON"));
    if (rows !== undefined) return rows;
  }
  return fail("E-CAPABILITY", "tableDiff() requires a live Connection, Transport, or queryable session.");
}

function resolveConnTableFrame(conn: unknown, rawName: string): Fr | undefined {
  if (conn === null || typeof conn !== "object") return undefined;
  const dbMap = (conn as { readonly db?: Record<string, Record<string, unknown>> }).db;
  if (!dbMap || typeof dbMap !== "object") return undefined;
  const trimmed = rawName.trim();
  const dot = trimmed.indexOf(".");
  if (dot >= 0) {
    const db = trimmed.slice(0, dot);
    const tbl = trimmed.slice(dot + 1);
    const candidate = Object.hasOwn(dbMap, db) && dbMap[db] && Object.hasOwn(dbMap[db]!, tbl) ? dbMap[db]![tbl] : undefined;
    return isFrame(candidate) ? (candidate as Fr) : undefined;
  }
  const matches: Fr[] = [];
  for (const dbObj of Object.values(dbMap)) {
    if (dbObj && typeof dbObj === "object" && Object.hasOwn(dbObj, trimmed) && isFrame(dbObj[trimmed])) {
      matches.push(dbObj[trimmed] as Fr);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function resolveSideSql(
  side: TableDiffSide,
  label: string,
  conn: unknown,
): { readonly sql: string; readonly cols?: readonly string[]; readonly isTable: boolean } {
  if (isFrame(side)) {
    const fr = applyConnectionFramePlugins(conn, side as Fr);
    const compiled = fr.sql();
    if (compiled.unbound.length > 0) {
      fail("E-PARAM", `tableDiff() ${label} frame has unbound parameter(s): ${compiled.unbound.map((p) => p.name).join(", ")}.`);
    }
    const querySql = inlineSqlParams(compiled.sql, compiled.params);
    return {
      sql: `(${querySql})`,
      cols: fr.cols.length > 0 ? fr.cols.map((c) => c.name) : undefined,
      isTable: false,
    };
  }
  if (typeof side === "string") {
    const trimmed = side.trim();
    const dot = trimmed.indexOf(".");
    if (dot === 0 || dot === trimmed.length - 1 || (dot > 0 && trimmed.indexOf(".", dot + 1) >= 0)) {
      fail("E-NAME", `tableDiff() ${label} table ${JSON.stringify(side)} must be "table" or "database.table".`);
    }
    if (hasStrictTenantRls(conn)) {
      const resolvedFrame = resolveConnTableFrame(conn, trimmed);
      if (!resolvedFrame) {
        fail("E-ROLE", `tenantRlsPlugin: tableDiff() cannot verify unknown table ${JSON.stringify(side)} under mandatory tenant isolation.`, {
          suggestion: "Pass a catalog table handle from conn.db.<database>.<table> or add the table to exemptTables.",
        });
      }
      return resolveSideSql(resolvedFrame as unknown as TableDiffSide, label, conn);
    }
    if (dot < 0) {
      return { sql: quote(ident(trimmed)), isTable: true };
    }
    return {
      sql: `${quote(ident(trimmed.slice(0, dot)))}.${quote(ident(trimmed.slice(dot + 1)))}`,
      isTable: true,
    };
  }
  return fail("E-TYPE", `tableDiff() ${label} must be a Frame or table name string.`);
}

async function resolveCommonColumns(
  conn: unknown,
  left: { readonly sql: string; readonly cols?: readonly string[]; readonly isTable: boolean },
  right: { readonly sql: string; readonly cols?: readonly string[]; readonly isTable: boolean },
  keys: readonly string[],
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const describe = async (side: { readonly sql: string; readonly cols?: readonly string[]; readonly isTable: boolean }): Promise<readonly string[]> => {
    if (side.cols) return side.cols;
    const describeSql = side.isTable ? `DESCRIBE TABLE ${side.sql}` : `DESCRIBE ${side.sql}`;
    const rows = await runDiffQueryRows(conn, describeSql, [], signal);
    return rows.map((r) => String(r["name"] ?? "")).filter(Boolean);
  };
  const keySet = new Set(keys);
  const [lCols, rCols] = await Promise.all([describe(left), describe(right)]);
  const rSet = new Set(rCols);
  return lCols.filter((c) => rSet.has(c) && !keySet.has(c));
}

/**
 * ClickHouse-native `FULL OUTER JOIN` + `cityHash64(tuple(...))` parity diff between two tables or frames
 * (`@chdf/chdf/seal`, L8, ADR 0245).
 *
 * Uses null-safe `<=>` key matching and explicit presence flags so results are identical under both
 * `join_use_nulls = 0` and `join_use_nulls = 1`, and wraps compared values in `tuple(...)` so `NULL`
 * cells never propagate through `cityHash64(...)`.
 */
export async function tableDiff(
  conn: unknown,
  left: TableDiffSide,
  right: TableDiffSide,
  options: TableDiffOptions,
): Promise<TableDiffResult> {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    fail("E-TYPE", "tableDiff() requires an options object with { keys }.");
  }
  if (!Array.isArray(options.keys) || options.keys.length === 0) {
    fail("E-TYPE", "tableDiff() requires a non-empty `keys` array.");
  }
  const seenKeys = new Set<string>();
  const keys = options.keys.map((k) => {
    const clean = userName(k, "tableDiff key");
    if (seenKeys.has(clean)) fail("E-DUPCOL", `tableDiff() contains duplicate key column ${JSON.stringify(clean)}.`);
    seenKeys.add(clean);
    return clean;
  });

  const sampleLimit = options.sampleLimit ?? 0;
  if (!Number.isSafeInteger(sampleLimit) || sampleLimit < 0) {
    fail("E-TYPE", `tableDiff() sampleLimit must be a non-negative integer, got ${String(options.sampleLimit)}.`);
  }

  const leftSide = resolveSideSql(left, "left", conn);
  const rightSide = resolveSideSql(right, "right", conn);

  let compareCols: readonly string[];
  if (options.columns !== undefined) {
    if (!Array.isArray(options.columns)) fail("E-TYPE", "tableDiff() columns must be an array of column names.");
    const seen = new Set<string>();
    compareCols = options.columns.map((c) => {
      const clean = userName(c, "tableDiff column");
      if (seen.has(clean)) fail("E-DUPCOL", `tableDiff() contains duplicate column ${JSON.stringify(clean)}.`);
      seen.add(clean);
      return clean;
    });
  } else {
    compareCols = await resolveCommonColumns(conn, leftSide, rightSide, keys, options.signal);
  }

  const keySelect = keys.map((k) => `${quote(k)} AS ${quote(k)}`).join(", ");
  const keyPartition = keys.map((k) => quote(k)).join(", ");
  const hashExpr = compareCols.length > 0
    ? `cityHash64(tuple(${compareCols.map((c) => quote(c)).join(", ")}))`
    : "toUInt64(0)";
  const occExpr = `row_number() OVER (PARTITION BY ${keyPartition} ORDER BY ${hashExpr}) AS \`_chdf_occ\``;
  const joinOn = [
    ...keys.map((k) => `\`_chdf_ls\`.${quote(k)} <=> \`_chdf_rs\`.${quote(k)}`),
    "`_chdf_ls`.`_chdf_occ` = `_chdf_rs`.`_chdf_occ`",
  ].join(" AND ");
  const fromClause =
    `FROM (SELECT ${keySelect}, toUInt8(1) AS \`_chdf_l\`, ${hashExpr} AS \`_chdf_hl\`, ${occExpr} FROM ${leftSide.sql}) AS \`_chdf_ls\`\n` +
    `FULL OUTER JOIN (SELECT ${keySelect}, toUInt8(1) AS \`_chdf_r\`, ${hashExpr} AS \`_chdf_hr\`, ${occExpr} FROM ${rightSide.sql}) AS \`_chdf_rs\`\n` +
    `ON ${joinOn}`;

  const sql =
    "SELECT\n" +
    "  toString(countIf(coalesce(`_chdf_l`, 0) = 1)) AS `row_count_left`,\n" +
    "  toString(countIf(coalesce(`_chdf_r`, 0) = 1)) AS `row_count_right`,\n" +
    "  toString(countIf(coalesce(`_chdf_l`, 0) = 1 AND coalesce(`_chdf_r`, 0) = 0)) AS `only_in_left`,\n" +
    "  toString(countIf(coalesce(`_chdf_l`, 0) = 0 AND coalesce(`_chdf_r`, 0) = 1)) AS `only_in_right`,\n" +
    "  toString(countIf(coalesce(`_chdf_l`, 0) = 1 AND coalesce(`_chdf_r`, 0) = 1 AND `_chdf_hl` != `_chdf_hr`)) AS `value_diffs`\n" +
    fromClause;

  const rows = await runDiffQueryRows(conn, sql, [], options.signal);
  const row = rows[0] ?? {};
  const rowCountLeft = Number(row["row_count_left"] ?? 0);
  const rowCountRight = Number(row["row_count_right"] ?? 0);
  const onlyInLeft = Number(row["only_in_left"] ?? 0);
  const onlyInRight = Number(row["only_in_right"] ?? 0);
  const valueDiffs = Number(row["value_diffs"] ?? 0);
  const equal = onlyInLeft === 0 && onlyInRight === 0 && valueDiffs === 0 && rowCountLeft === rowCountRight;

  let samples: readonly TableDiffSample[] | undefined;
  if (!equal && sampleLimit > 0) {
    const sampleKeys = keys
      .map((k, i) => `if(coalesce(\`_chdf_l\`, 0) = 1, \`_chdf_ls\`.${quote(k)}, \`_chdf_rs\`.${quote(k)}) AS ${quote(`_chdf_k_${i}`)}`)
      .join(", ");
    const sampleSql =
      "SELECT\n" +
      "  multiIf(coalesce(`_chdf_l`, 0) = 1 AND coalesce(`_chdf_r`, 0) = 0, 'onlyInLeft', coalesce(`_chdf_l`, 0) = 0 AND coalesce(`_chdf_r`, 0) = 1, 'onlyInRight', 'valueDiff') AS `_chdf_kind`,\n" +
      `  toString(\`_chdf_hl\`) AS \`_chdf_hl_s\`,\n` +
      `  toString(\`_chdf_hr\`) AS \`_chdf_hr_s\`,\n` +
      `  ${sampleKeys}\n` +
      fromClause +
      "\nWHERE coalesce(`_chdf_l`, 0) != coalesce(`_chdf_r`, 0) OR `_chdf_hl` != `_chdf_hr`" +
      "\nLIMIT {_chdf_limit:UInt64}";
    const sampleRows = await runDiffQueryRows(
      conn,
      sampleSql,
      [{ name: "_chdf_limit", type: "UInt64", value: String(sampleLimit) }],
      options.signal,
    );
    samples = Object.freeze(sampleRows.map((sr) => {
      const kind = String(sr["_chdf_kind"]) as TableDiffSample["kind"];
      const keyObj: Record<string, unknown> = {};
      keys.forEach((k, i) => {
        keyObj[k] = sr[`_chdf_k_${i}`];
      });
      return Object.freeze({
        kind,
        keys: Object.freeze(keyObj),
        ...(kind !== "onlyInRight" ? { leftHash: String(sr["_chdf_hl_s"]) } : {}),
        ...(kind !== "onlyInLeft" ? { rightHash: String(sr["_chdf_hr_s"]) } : {}),
      });
    }));
  }

  return Object.freeze({
    equal,
    onlyInLeft,
    onlyInRight,
    valueDiffs,
    rowCountLeft,
    rowCountRight,
    sql,
    ...(samples !== undefined ? { samples } : {}),
  });
}
