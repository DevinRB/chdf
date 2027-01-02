// Role-aware incrementalization planner & Feldera/DBSP ANSI/Calcite SQL emitter (ADR 0257).
// Imported ONLY by `src/seal.ts` (`@chdf/chdf/seal`) — never by `src/index.ts` or `src/sealed.ts`.
// Zero `node:*` imports, zero runtime deps, zero Arrow imports; 100% pure and synchronous (L10).

import type { AnyFrame, Catalog, FixedDuration, MvRefreshOptions, MvSynthesisResult, Roles } from "../spec/contracts.ts";
import { bind } from "./bind.ts";
import { ident } from "./classify.ts";
import { civilDate, instantWire } from "./dtype.ts";
import { ChdfError, fail } from "./errors.ts";
import type { Node, Scope, SortKey } from "./expr.ts";
import { isFrame, sourceColsOf, type Fr } from "./frame.ts";
import { synthesizeMv } from "./mv.ts";
import { planHash, type Bucket, type Plan, type PlanNode } from "./plan.ts";
import { sourceKey, type Col } from "./sql.ts";
import { takes } from "./takes.ts";
import type { RType } from "./types.ts";

// ---- Public Types ------------------------------------------------------------------------------

export type IncrementalizationEngine =
  | "clickhouse-incremental-mv"
  | "clickhouse-refreshable-mv"
  | "feldera-dbsp";

export type IncrementalizationRoute = IncrementalizationEngine | "blocked";

export type IncrementalizationPreference =
  | "auto"
  | "clickhouse-incremental"
  | "clickhouse-refreshable"
  | "feldera-dbsp";

export type StatefulFeature =
  | "join"
  | "semiJoin"
  | "antiJoin"
  | "asofJoin"
  | "window"
  | "shift"
  | "latestBy"
  | "dedup"
  | "qualify"
  | "distinct"
  | "resample"
  | "union"
  | "sort"
  | "limit"
  | "limitBy"
  | "explode"
  | "unpivot"
  | "subquery"
  | "inSubquery"
  | "rollup"
  | "cube"
  | "nestedAggregate";

export interface InferredLateness {
  readonly column?: string;
  readonly seconds: number;
  readonly intervalSql: string;
  readonly source: "override" | "role.lateness" | "role.eventTime" | "role.recordedAt" | "role.knownAt" | "default";
  readonly role?: "eventTime" | "knownAt" | "recordedAt";
}

export interface IncrementalizationBlocker {
  readonly engine: IncrementalizationEngine;
  readonly code: string;
  readonly reason: string;
}

export type FelderaConnectorSpec =
  | string
  | Readonly<Record<string, unknown>>
  | readonly Readonly<Record<string, unknown>>[];

export interface FelderaSqlOptions {
  readonly viewName?: string;
  readonly lateness?: string | number | FixedDuration;
  readonly latenessColumn?: string;
  readonly connectors?: Readonly<Record<string, FelderaConnectorSpec>>;
  readonly catalog?: Catalog<any, any>;
  readonly materialize?: boolean;
}

export interface FelderaTableDdl {
  readonly sourceKey: string;
  readonly database: string;
  readonly table: string;
  readonly name: string;
  readonly latenessColumn?: string;
  readonly latenessInterval?: string;
  readonly ddl: string;
}

export interface FelderaSqlProgram {
  readonly dialect: "feldera-calcite-ansi";
  readonly planHash: string;
  readonly viewName: string;
  readonly tables: readonly FelderaTableDdl[];
  readonly viewDdl: string;
  readonly statements: readonly string[];
  readonly sql: string;
  readonly inferredLateness: InferredLateness;
  readonly warnings: readonly string[];
}

export interface IncrementalizationOptions {
  readonly prefer?: IncrementalizationPreference;
  readonly lateness?: string | number | FixedDuration;
  readonly latenessColumn?: string;
  readonly database?: string;
  readonly tableName?: string;
  readonly viewName?: string;
  readonly refresh?: MvRefreshOptions;
  readonly partitionBy?: string | readonly string[];
  readonly orderBy?: readonly string[];
  readonly catalog?: Catalog<any, any>;
  readonly onCluster?: string;
  readonly populateAtomically?: boolean;
  readonly connectors?: Readonly<Record<string, FelderaConnectorSpec>>;
}

export interface IncrementalizationPlan {
  readonly route: IncrementalizationRoute;
  readonly planHash: string;
  readonly preferred: IncrementalizationPreference;
  readonly detectedFeatures: readonly StatefulFeature[];
  readonly reasons: readonly string[];
  readonly blockers: readonly IncrementalizationBlocker[];
  readonly inferredLateness: InferredLateness;
  readonly clickhouseMvSql?: string;
  readonly clickhouseMv?: MvSynthesisResult;
  readonly felderaSql?: string;
  readonly felderaProgram?: FelderaSqlProgram;
}

// ---- Constants & Pure Helpers ------------------------------------------------------------------

const DEFAULT_CLOCK_LATENESS_SECONDS = 300;
const DEFAULT_REFRESH: MvRefreshOptions = Object.freeze({ every: "5 MINUTE" });
const NS_PER_SECOND = 1_000_000_000n;

const PREFERENCES = new Set<IncrementalizationPreference>([
  "auto",
  "clickhouse-incremental",
  "clickhouse-refreshable",
  "feldera-dbsp",
]);

const FEATURE_ORDER: readonly StatefulFeature[] = [
  "join",
  "semiJoin",
  "antiJoin",
  "asofJoin",
  "window",
  "shift",
  "latestBy",
  "dedup",
  "qualify",
  "distinct",
  "resample",
  "union",
  "sort",
  "limit",
  "limitBy",
  "explode",
  "unpivot",
  "subquery",
  "inSubquery",
  "rollup",
  "cube",
  "nestedAggregate",
];

const DBSP_ADVANTAGED_FEATURES = new Set<StatefulFeature>([
  "join",
  "semiJoin",
  "antiJoin",
  "asofJoin",
  "window",
  "shift",
  "latestBy",
  "dedup",
  "qualify",
  "distinct",
  "union",
  "limitBy",
  "subquery",
  "inSubquery",
  "rollup",
  "cube",
  "nestedAggregate",
]);

const CH_INC_SUPPORTED_KERNELS = new Set([
  "count",
  "sum",
  "min",
  "max",
  "mean",
  "nunique",
  "wavg",
  "quantile",
  "quantiles",
  "topK",
  "groupArray",
  "groupUniqArray",
  "stringAgg",
  "any",
  "anyLast",
  "windowFunnel",
  "var",
  "std",
  "cov",
  "corr",
  "argMax",
  "argMin",
  "first",
  "last",
]);

const FINITE_NUMBER_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const INT_LITERAL_RE = /^-?\d+$/;
const LATENESS_TEXT_RE = /^(\d+(?:\.\d+)?)\s*(ms|millisecond|milliseconds|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i;

/** L8 ANSI/Calcite double-quoted identifier (`"` escaped as `""`). */
function quoteAnsi(name: string): string {
  return `"${ident(name).replace(/"/g, '""')}"`;
}

/** L8 ANSI/Calcite single-quoted string literal (`'` escaped as `''`). */
function quoteAnsiString(value: string): string {
  if (typeof value !== "string" || value.includes("\0")) {
    fail("E-VALUE", "ANSI SQL string literal cannot contain NUL bytes.");
  }
  return `'${value.replace(/'/g, "''")}'`;
}

/** Iteratively freeze plain objects and arrays (L10, L13) while skipping opaque Frames. */
function deepFreeze<T>(root: T): T {
  const stack: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    if (isFrame(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
      Object.freeze(cur);
    } else {
      const proto = Object.getPrototypeOf(cur);
      if (proto === Object.prototype || proto === null) {
        const vals = Object.values(cur as Record<string, unknown>);
        for (let i = 0; i < vals.length; i++) stack.push(vals[i]);
        Object.freeze(cur);
      }
    }
  }
  return root;
}

function formatIntervalSql(seconds: number): string {
  const safe = Math.max(0, Math.ceil(seconds));
  if (safe === 0) return "INTERVAL '0' SECOND";
  if (safe % 86_400 === 0) return `INTERVAL '${safe / 86_400}' DAY`;
  if (safe % 3_600 === 0) return `INTERVAL '${safe / 3_600}' HOUR`;
  if (safe % 60 === 0) return `INTERVAL '${safe / 60}' MINUTE`;
  return `INTERVAL '${safe}' SECOND`;
}

function nsToCeilSeconds(nsRaw: string, label: string): { readonly seconds: number; readonly rounded: boolean } {
  if (!INT_LITERAL_RE.test(nsRaw)) {
    fail("E-VALUE", `${label} duration nanoseconds must be an integer string, got ${JSON.stringify(nsRaw)}.`);
  }
  const ns = BigInt(nsRaw);
  if (ns < 0n) fail("E-VALUE", `${label} duration cannot be negative.`);
  const whole = ns / NS_PER_SECOND;
  const rem = ns % NS_PER_SECOND;
  const secs = rem === 0n ? whole : whole + 1n;
  if (secs > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail("E-VALUE", `${label} duration exceeds safe integer seconds.`);
  }
  return { seconds: Number(secs), rounded: rem !== 0n };
}

function parseLatenessOverride(raw: string | number | FixedDuration): { readonly seconds: number; readonly rounded: boolean } {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) {
      fail("E-TYPE", `lateness must be a non-negative finite number of seconds, duration string, or FixedDuration, got ${String(raw)}.`);
    }
    const ceil = Math.ceil(raw);
    return { seconds: ceil, rounded: ceil !== raw };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (INT_LITERAL_RE.test(trimmed)) {
      const secs = Number(trimmed);
      if (!Number.isSafeInteger(secs) || secs < 0) {
        fail("E-VALUE", `lateness ${JSON.stringify(raw)} must be a non-negative safe integer number of seconds.`);
      }
      return { seconds: secs, rounded: false };
    }
    const m = LATENESS_TEXT_RE.exec(trimmed);
    if (!m) {
      fail("E-TYPE", `Invalid lateness ${JSON.stringify(raw)}; expected e.g. "5 MINUTE", "30s", "1 HOUR", seconds number, or FixedDuration.`);
    }
    const amount = Number(m[1]!);
    if (!Number.isFinite(amount) || amount < 0) {
      fail("E-VALUE", `Invalid lateness amount in ${JSON.stringify(raw)}.`);
    }
    const unit = m[2]!.toLowerCase();
    let mult = 1;
    if (unit === "ms" || unit === "millisecond" || unit === "milliseconds") mult = 0.001;
    else if (unit.startsWith("m")) mult = 60;
    else if (unit.startsWith("h")) mult = 3_600;
    else if (unit.startsWith("d")) mult = 86_400;
    else if (unit.startsWith("w")) mult = 604_800;
    const rawSec = amount * mult;
    const ceil = Math.ceil(rawSec);
    return { seconds: ceil, rounded: Math.abs(ceil - rawSec) > 1e-12 };
  }
  if (raw !== null && typeof raw === "object" && (raw as { kind?: unknown }).kind === "fixed" && typeof (raw as { ns?: unknown }).ns === "string") {
    return nsToCeilSeconds(raw.ns, "lateness");
  }
  return fail("E-TYPE", `lateness must be a non-negative number, duration string, or FixedDuration.`);
}

function findSourceClockRoles(root: PlanNode): ReturnType<Fr["roles"]>["roles"] | undefined {
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  let fallback: ReturnType<Fr["roles"]>["roles"] | undefined;
  while (todo.length > 0) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    if ((cur as { kind?: unknown }).kind === "annotate") {
      const roles = (cur as Extract<PlanNode, { kind: "annotate" }>).roles;
      if (roles.lateness !== undefined && roles.eventTime !== undefined) return roles;
      if (!fallback && (roles.eventTime !== undefined || roles.recordedAt !== undefined || roles.knownAt !== undefined)) {
        fallback = roles;
      }
    }
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) todo.push(cur[i]);
    } else {
      const vals = Object.values(cur as Record<string, unknown>);
      for (let i = vals.length - 1; i >= 0; i--) todo.push(vals[i]);
    }
  }
  return fallback;
}

function mergeRoles(inner: Roles, outer: Roles | undefined): Roles {
  if (!outer) return inner;
  return {
    ...inner,
    ...outer,
  };
}

function reverseRenameRoles(roles: Roles | undefined, pairs: readonly (readonly [string, string])[]): Roles | undefined {
  if (!roles || pairs.length === 0) return roles;
  const rev = new Map<string, string>();
  for (const [from, to] of pairs) rev.set(to, from);
  let changed = false;
  const nextEventTime = roles.eventTime !== undefined && rev.has(roles.eventTime) ? ((changed = true), rev.get(roles.eventTime)!) : roles.eventTime;
  const nextRec =
    roles.recordedAt !== undefined && rev.has(roles.recordedAt.column)
      ? ((changed = true), { ...roles.recordedAt, column: rev.get(roles.recordedAt.column)! })
      : roles.recordedAt;
  const nextKnown =
    roles.knownAt !== undefined && rev.has(roles.knownAt.column)
      ? ((changed = true), { ...roles.knownAt, column: rev.get(roles.knownAt.column)! })
      : roles.knownAt;
  if (!changed) return roles;
  return {
    ...roles,
    ...(nextEventTime !== undefined ? { eventTime: nextEventTime } : {}),
    ...(nextRec !== undefined ? { recordedAt: nextRec } : {}),
    ...(nextKnown !== undefined ? { knownAt: nextKnown } : {}),
  };
}

function collectExprSubqueryPlans(root: unknown): PlanNode[] {
  const plans: PlanNode[] = [];
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length > 0) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const kind = (cur as { kind?: unknown }).kind;
    if ((kind === "subquery" || kind === "inSubquery") && "plan" in cur) {
      plans.push((cur as { readonly plan: PlanNode }).plan);
      if ("arg" in cur) todo.push((cur as { readonly arg: unknown }).arg);
      continue;
    }
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) todo.push(cur[i]);
    } else {
      const vals = Object.values(cur as Record<string, unknown>);
      for (let i = vals.length - 1; i >= 0; i--) todo.push(vals[i]);
    }
  }
  return plans;
}

/** Collect declared Roles per scan `sourceKey` by walking each branch independently (L13). */
function collectScanRoles(root: PlanNode): ReadonlyMap<string, Roles> {
  const scanRoles = new Map<string, Roles>();
  const stack: { readonly node: PlanNode; readonly inherited?: Roles }[] = [{ node: root }];
  while (stack.length > 0) {
    const item = stack.pop()!;
    const { node, inherited } = item;
    switch (node.kind) {
      case "annotate":
        stack.push({ node: node.source, inherited: mergeRoles(node.roles, inherited) });
        break;
      case "scan": {
        if (inherited) {
          const k = sourceKey(node.database, node.table);
          const prev = scanRoles.get(k);
          scanRoles.set(k, prev ? mergeRoles(prev, inherited) : inherited);
        }
        break;
      }
      case "join":
        stack.push({ node: node.right });
        stack.push({ node: node.left, ...(inherited ? { inherited } : {}) });
        for (const sub of collectExprSubqueryPlans(node.where)) stack.push({ node: sub });
        break;
      case "asofJoin":
        stack.push({ node: node.right });
        stack.push({ node: node.left, ...(inherited ? { inherited } : {}) });
        if (node.validate) {
          for (const sub of collectExprSubqueryPlans(node.validate.valid)) stack.push({ node: sub });
        }
        if (node.recordedAt && "cutoff" in node.recordedAt) {
          for (const sub of collectExprSubqueryPlans(node.recordedAt.cutoff)) stack.push({ node: sub });
        }
        break;
      case "union":
        for (let i = node.inputs.length - 1; i >= 0; i--) {
          stack.push({ node: node.inputs[i]!, ...(inherited ? { inherited } : {}) });
        }
        break;
      case "rename": {
        const mapped = reverseRenameRoles(inherited, node.pairs);
        stack.push({ node: node.source, ...(mapped ? { inherited: mapped } : {}) });
        break;
      }
      case "filter":
        stack.push({ node: node.source, ...(inherited ? { inherited } : {}) });
        for (const sub of collectExprSubqueryPlans(node.predicates)) stack.push({ node: sub });
        break;
      case "project":
        stack.push({ node: node.source, ...(inherited ? { inherited } : {}) });
        for (const sub of collectExprSubqueryPlans(node.exprs)) stack.push({ node: sub });
        break;
      case "aggregate":
        stack.push({ node: node.source, ...(inherited ? { inherited } : {}) });
        for (const sub of collectExprSubqueryPlans([node.keys, node.measures, node.bucket])) stack.push({ node: sub });
        break;
      case "sort":
        stack.push({ node: node.source, ...(inherited ? { inherited } : {}) });
        for (const sub of collectExprSubqueryPlans(node.keys)) stack.push({ node: sub });
        break;
      case "latestBy":
        stack.push({ node: node.source, ...(inherited ? { inherited } : {}) });
        for (const sub of collectExprSubqueryPlans([node.key, node.orderBy])) stack.push({ node: sub });
        break;
      case "drop":
      case "distinct":
      case "limit":
      case "limitBy":
      case "explode":
      case "unpivot":
      case "expect":
        stack.push({ node: node.source, ...(inherited ? { inherited } : {}) });
        break;
      case "view":
      case "inline":
      case "rawQuery":
        break;
    }
  }
  return scanRoles;
}

function inferLateness(
  frame: Fr,
  override?: string | number | FixedDuration,
  latenessColumn?: string,
): { readonly inferred: InferredLateness; readonly warning?: string } {
  const topRoles = frame.roles().roles;
  const sourceRoles = findSourceClockRoles(frame.toIR().root);
  const hasTopLateness = topRoles.lateness !== undefined && topRoles.eventTime !== undefined;
  const hasTopClock = topRoles.eventTime !== undefined || topRoles.recordedAt !== undefined || topRoles.knownAt !== undefined;
  const roles = hasTopLateness
    ? topRoles
    : sourceRoles?.lateness !== undefined && sourceRoles.eventTime !== undefined
      ? {
          ...topRoles,
          eventTime: topRoles.eventTime ?? sourceRoles.eventTime,
          lateness: sourceRoles.lateness,
        }
      : hasTopClock
        ? topRoles
        : (sourceRoles ?? topRoles);
  const colOverride = latenessColumn !== undefined ? ident(latenessColumn) : undefined;
  const roleCol = roles.eventTime ?? roles.recordedAt?.column ?? roles.knownAt?.column;
  const roleKind: InferredLateness["role"] =
    roles.eventTime !== undefined
      ? "eventTime"
      : roles.recordedAt !== undefined
        ? "recordedAt"
        : roles.knownAt !== undefined
          ? "knownAt"
          : undefined;
  const resolvedCol = colOverride ?? roleCol;

  if (override !== undefined) {
    const parsed = parseLatenessOverride(override);
    const inferred: InferredLateness = {
      ...(resolvedCol !== undefined ? { column: resolvedCol } : {}),
      seconds: parsed.seconds,
      intervalSql: formatIntervalSql(parsed.seconds),
      source: "override",
      ...(roleKind !== undefined && colOverride === undefined ? { role: roleKind } : {}),
    };
    return parsed.rounded
      ? { inferred, warning: `Lateness rounded up to whole seconds (${inferred.intervalSql}) for ANSI/Calcite DDL.` }
      : { inferred };
  }

  if (roles.lateness !== undefined && roles.eventTime !== undefined) {
    const parsed = nsToCeilSeconds(roles.lateness.ns, "roles.lateness");
    const inferred: InferredLateness = {
      column: colOverride ?? roles.eventTime,
      seconds: parsed.seconds,
      intervalSql: formatIntervalSql(parsed.seconds),
      source: "role.lateness",
      role: "eventTime",
    };
    return parsed.rounded
      ? { inferred, warning: `Role lateness rounded up to whole seconds (${inferred.intervalSql}) for ANSI/Calcite DDL.` }
      : { inferred };
  }

  if (roles.eventTime !== undefined) {
    return {
      inferred: {
        column: colOverride ?? roles.eventTime,
        seconds: DEFAULT_CLOCK_LATENESS_SECONDS,
        intervalSql: formatIntervalSql(DEFAULT_CLOCK_LATENESS_SECONDS),
        source: "role.eventTime",
        role: "eventTime",
      },
    };
  }

  if (roles.recordedAt !== undefined) {
    return {
      inferred: {
        column: colOverride ?? roles.recordedAt.column,
        seconds: DEFAULT_CLOCK_LATENESS_SECONDS,
        intervalSql: formatIntervalSql(DEFAULT_CLOCK_LATENESS_SECONDS),
        source: "role.recordedAt",
        role: "recordedAt",
      },
    };
  }

  if (roles.knownAt !== undefined) {
    return {
      inferred: {
        column: colOverride ?? roles.knownAt.column,
        seconds: DEFAULT_CLOCK_LATENESS_SECONDS,
        intervalSql: formatIntervalSql(DEFAULT_CLOCK_LATENESS_SECONDS),
        source: "role.knownAt",
        role: "knownAt",
      },
    };
  }

  return {
    inferred: {
      ...(colOverride !== undefined ? { column: colOverride } : {}),
      seconds: 0,
      intervalSql: formatIntervalSql(0),
      source: "default",
    },
  };
}

function resolveCatalogScanCols(
  cat: Catalog<any, any> | undefined,
  database: string,
  table: string,
): readonly Col[] | undefined {
  if (!cat) return undefined;
  try {
    const tbl = (cat as unknown as { table(db: string, name: string): unknown }).table(database, table);
    if (isFrame(tbl)) return tbl.cols;
  } catch {
    // Table absent from provided catalog.
  }
  return undefined;
}

function collectScans(root: PlanNode): readonly Extract<PlanNode, { kind: "scan" }>[] {
  const scans: Extract<PlanNode, { kind: "scan" }>[] = [];
  const seenKeys = new Set<string>();
  const todo: unknown[] = [root];
  const seenObjs = new WeakSet<object>();
  while (todo.length > 0) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || seenObjs.has(cur)) continue;
    seenObjs.add(cur);
    const kind = (cur as { kind?: unknown }).kind;
    if (kind === "scan") {
      const scan = cur as Extract<PlanNode, { kind: "scan" }>;
      const k = sourceKey(scan.database, scan.table);
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        scans.push(scan);
      }
      continue;
    }
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) todo.push(cur[i]);
    } else {
      const vals = Object.values(cur as Record<string, unknown>);
      for (let i = vals.length - 1; i >= 0; i--) todo.push(vals[i]);
    }
  }
  return scans;
}

function exprHasWindowOrShift(root: Node): boolean {
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length > 0) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const kind = (cur as { kind?: unknown }).kind;
    if (kind === "window" || kind === "shift") return true;
    if (kind === "subquery" || kind === "inSubquery" || kind === "lambda") continue;
    for (const v of Array.isArray(cur) ? cur : Object.values(cur)) todo.push(v);
  }
  return false;
}

function buildSourcesMap(
  frame: Fr,
  scans: readonly Extract<PlanNode, { kind: "scan" }>[],
  cat: Catalog<any, any> | undefined,
): Map<string, readonly Col[]> {
  const lookupCols = sourceColsOf(frame);
  const sources = new Map<string, readonly Col[]>();
  for (const scan of scans) {
    const k = sourceKey(scan.database, scan.table);
    const cols = lookupCols(scan) ?? resolveCatalogScanCols(cat, scan.database, scan.table);
    if (cols && cols.length > 0) sources.set(k, cols);
  }
  return sources;
}

// ---- Plan Analysis for Routing -----------------------------------------------------------------

interface PlanInspection {
  readonly features: readonly StatefulFeature[];
  readonly hasAggregation: boolean;
  readonly chIncIssues: readonly string[];
}

function inspectPlan(root: PlanNode): PlanInspection {
  const featureSet = new Set<StatefulFeature>();
  const chIncIssues: string[] = [];
  let hasAggregation = false;

  // Walk linear spine first for nestedAggregate, pre-agg sort/limit, and top-level structure.
  let aggDepth = 0;
  let seenAgg = false;
  let curSpine: PlanNode | undefined = root;
  while (curSpine) {
    if (curSpine.kind === "aggregate") {
      hasAggregation = true;
      aggDepth++;
      if (aggDepth > 1) {
        featureSet.add("nestedAggregate");
        chIncIssues.push("Nested aggregations are unsupported in ClickHouse incremental MVs.");
      }
      seenAgg = true;
      curSpine = curSpine.source;
      continue;
    }
    if (seenAgg && (curSpine.kind === "sort" || curSpine.kind === "limit")) {
      chIncIssues.push(`Pre-aggregation ${curSpine.kind}() is unsupported in ClickHouse incremental MVs.`);
    }
    curSpine = "source" in curSpine ? curSpine.source : undefined;
  }

  // Iterative full tree walk (L13).
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length > 0) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const kind = (cur as { kind?: unknown }).kind;
    if (typeof kind === "string") {
      switch (kind) {
        case "scan": {
          const s = cur as Extract<PlanNode, { kind: "scan" }>;
          if (s.final) chIncIssues.push("FINAL scans are unsupported in ClickHouse incremental MVs.");
          if (s.sample) chIncIssues.push("SAMPLE scans are unsupported in ClickHouse incremental MVs.");
          break;
        }
        case "join": {
          const j = cur as Extract<PlanNode, { kind: "join" }>;
          if (j.how === "semi") {
            featureSet.add("semiJoin");
            chIncIssues.push("Semi-joins require stateful cross-stream lookup.");
          } else if (j.how === "anti") {
            featureSet.add("antiJoin");
            chIncIssues.push("Anti-joins require stateful cross-stream lookup.");
          } else {
            featureSet.add("join");
            chIncIssues.push(`${j.how} join requires stateful maintenance.`);
          }
          break;
        }
        case "asofJoin":
          featureSet.add("asofJoin");
          chIncIssues.push("ASOF joins require stateful time-ordered matching.");
          break;
        case "union":
          featureSet.add("union");
          chIncIssues.push("UNION plans are unsupported in ClickHouse incremental MVs.");
          break;
        case "distinct":
          featureSet.add("distinct");
          chIncIssues.push("DISTINCT requires stateful deduplication across batches.");
          break;
        case "latestBy":
          featureSet.add("latestBy");
          chIncIssues.push("latestBy() requires stateful per-key state tracking.");
          break;
        case "limitBy": {
          const lb = cur as Extract<PlanNode, { kind: "limitBy" }>;
          if (lb.n === 1 && lb.by.length > 0) {
            featureSet.add("dedup");
            chIncIssues.push("dedup() (limitBy 1) requires stateful per-key deduplication.");
          } else {
            featureSet.add("limitBy");
            chIncIssues.push("limitBy() requires stateful per-key ranking.");
          }
          break;
        }
        case "sort":
          featureSet.add("sort");
          break;
        case "limit":
          featureSet.add("limit");
          break;
        case "explode":
          featureSet.add("explode");
          chIncIssues.push("explode() is unsupported in ClickHouse incremental MVs.");
          break;
        case "unpivot":
          featureSet.add("unpivot");
          chIncIssues.push("unpivot() is unsupported in ClickHouse incremental MVs.");
          break;
        case "aggregate": {
          const a = cur as Extract<PlanNode, { kind: "aggregate" }>;
          hasAggregation = true;
          if (a.bucket) {
            featureSet.add("resample");
            if (a.bucket.fill.policy !== "none") {
              chIncIssues.push(`resample({ fill: ${JSON.stringify(a.bucket.fill.policy)} }) is unsupported in ClickHouse incremental MVs.`);
            }
          }
          if (a.modifier === "rollup") {
            featureSet.add("rollup");
            chIncIssues.push("withRollup() is unsupported in ClickHouse incremental MVs.");
          } else if (a.modifier === "cube") {
            featureSet.add("cube");
            chIncIssues.push("withCube() is unsupported in ClickHouse incremental MVs.");
          }
          break;
        }
        case "filter": {
          const f = cur as Extract<PlanNode, { kind: "filter" }>;
          if (f.predicates.some(exprHasWindowOrShift)) {
            featureSet.add("qualify");
            chIncIssues.push("qualify() window filter requires stateful window maintenance.");
          }
          break;
        }
        case "window":
          featureSet.add("window");
          chIncIssues.push("Window expressions are unsupported in ClickHouse incremental MVs.");
          break;
        case "shift":
          featureSet.add("shift");
          chIncIssues.push("Shift (LAG/LEAD) expressions are unsupported in ClickHouse incremental MVs.");
          break;
        case "subquery":
          featureSet.add("subquery");
          chIncIssues.push("Scalar subquery() expressions are unsupported in ClickHouse incremental MVs.");
          break;
        case "inSubquery":
          featureSet.add("inSubquery");
          chIncIssues.push("isIn(frame) semi-subqueries are unsupported in ClickHouse incremental MVs.");
          break;
        case "raw":
        case "rawQuery":
          chIncIssues.push(`Raw SQL (${kind}) is unsupported in ClickHouse incremental MVs.`);
          break;
        case "call":
        case "aggCall": {
          const fn = String((cur as { fn?: unknown }).fn ?? "");
          chIncIssues.push(`Opaque server call ${fn}() is unsupported in ClickHouse incremental MVs.`);
          break;
        }
        case "param": {
          const pName = String((cur as { name?: unknown }).name ?? "");
          chIncIssues.push(`Unbound query parameter ${JSON.stringify(pName)} forbids materialized view DDL.`);
          break;
        }
        case "relativeTime":
          chIncIssues.push("Relative time (ago()/now()) evaluates at query time and forbids materialized view DDL.");
          break;
        case "view":
        case "inline":
          chIncIssues.push(`Source node ${kind} is unsupported in ClickHouse incremental MVs.`);
          break;
        case "agg": {
          const agg = cur as Extract<Node, { kind: "agg" }>;
          if (!CH_INC_SUPPORTED_KERNELS.has(agg.kernel)) {
            chIncIssues.push(`Aggregate kernel ${agg.kernel}() is unsupported in ClickHouse incremental MVs.`);
          }
          break;
        }
      }
    }
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) todo.push(cur[i]);
    } else {
      const vals = Object.values(cur as Record<string, unknown>);
      for (let i = vals.length - 1; i >= 0; i--) todo.push(vals[i]);
    }
  }

  return {
    features: FEATURE_ORDER.filter((f) => featureSet.has(f)),
    hasAggregation,
    chIncIssues,
  };
}

// ---- ANSI / Calcite / Feldera Type & Literal Emitters ------------------------------------------

function unwrapTypeWrapper(text: string): { readonly inner: string; readonly nullable: boolean } {
  let s = text.trim();
  let isNull = false;
  for (;;) {
    if (s.startsWith("Nullable(") && s.endsWith(")")) {
      isNull = true;
      s = s.slice(9, -1).trim();
    } else if (s.startsWith("LowCardinality(") && s.endsWith(")")) {
      s = s.slice(15, -1).trim();
    } else if (s.startsWith("SimpleAggregateFunction(") && s.endsWith(")")) {
      const body = s.slice("SimpleAggregateFunction(".length, -1);
      const comma = body.indexOf(",");
      if (comma < 0) break;
      s = body.slice(comma + 1).trim();
    } else {
      break;
    }
  }
  return { inner: s, nullable: isNull };
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inSingle = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inSingle) {
      if (ch === "\\" && i + 1 < text.length) i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function chTypeTextToAnsi(rawType: string, warnings?: string[]): string {
  const { inner } = unwrapTypeWrapper(rawType);
  if (inner === "Bool" || inner === "Boolean") return "BOOLEAN";
  if (inner === "Int8") return "TINYINT";
  if (inner === "Int16") return "SMALLINT";
  if (inner === "Int32") return "INTEGER";
  if (inner === "Int64") return "BIGINT";
  if (inner === "Int128" || inner === "Int256") {
    warnings?.push(`${inner} widened/mapped to DECIMAL(38, 0) in ANSI/Calcite SQL.`);
    return "DECIMAL(38, 0)";
  }
  if (inner === "UInt8") return "SMALLINT";
  if (inner === "UInt16") return "INTEGER";
  if (inner === "UInt32") return "BIGINT";
  if (inner === "UInt64") return "DECIMAL(20, 0)";
  if (inner === "UInt128" || inner === "UInt256") {
    warnings?.push(`${inner} widened/mapped to DECIMAL(38, 0) in ANSI/Calcite SQL.`);
    return "DECIMAL(38, 0)";
  }
  if (inner === "Float32") return "REAL";
  if (inner === "Float64") return "DOUBLE";
  const dec2 = /^Decimal\(\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(inner);
  if (dec2) {
    const rawP = Number(dec2[1]!);
    const rawS = Number(dec2[2]!);
    if (rawP >= 1 && rawS >= 0 && rawS <= rawP) {
      if (rawP > 38) {
        const clampedS = Math.min(rawS, 38);
        warnings?.push(`${inner} exceeds ANSI/Calcite max precision 38; clamped to DECIMAL(38, ${clampedS}).`);
        return `DECIMAL(38, ${clampedS})`;
      }
      return `DECIMAL(${rawP}, ${rawS})`;
    }
  }
  const decSized = /^Decimal(32|64|128|256)\(\s*(\d+)\s*\)$/.exec(inner);
  if (decSized) {
    const bits = decSized[1]!;
    const rawS = Number(decSized[2]!);
    const rawP = bits === "32" ? 9 : bits === "64" ? 18 : bits === "128" ? 38 : 76;
    if (rawS >= 0 && rawS <= rawP) {
      if (rawP > 38) {
        const clampedS = Math.min(rawS, 38);
        warnings?.push(`${inner} exceeds ANSI/Calcite max precision 38; clamped to DECIMAL(38, ${clampedS}).`);
        return `DECIMAL(38, ${clampedS})`;
      }
      return `DECIMAL(${rawP}, ${rawS})`;
    }
  }
  if (inner === "String" || inner.startsWith("Enum8(") || inner.startsWith("Enum16(") || inner === "IPv4" || inner === "IPv6") {
    return "VARCHAR";
  }
  const fixedStr = /^FixedString\((\d+)\)$/.exec(inner);
  if (fixedStr) {
    const n = Number(fixedStr[1]!);
    if (Number.isSafeInteger(n) && n >= 1) return `BINARY(${n})`;
  }
  if (inner === "UUID") return "UUID";
  if (inner === "Date" || inner === "Date32") return "DATE";
  if (inner === "DateTime" || inner.startsWith("DateTime(") || inner.startsWith("DateTime64(")) {
    return "TIMESTAMP";
  }
  if (inner === "JSON" || inner.startsWith("JSON(")) return "VARIANT";
  if (inner.startsWith("Array(") && inner.endsWith(")")) {
    const elem = chTypeTextToAnsi(inner.slice(6, -1), warnings);
    return `${elem} ARRAY`;
  }
  if (inner.startsWith("Map(") && inner.endsWith(")")) {
    const parts = splitTopLevelCommas(inner.slice(4, -1));
    if (parts.length === 2) {
      return `MAP<${chTypeTextToAnsi(parts[0]!, warnings)}, ${chTypeTextToAnsi(parts[1]!, warnings)}>`;
    }
  }
  if (inner.startsWith("Tuple(") && inner.endsWith(")")) {
    const parts = splitTopLevelCommas(inner.slice(6, -1));
    const fields = parts.map((part, idx) => {
      const named = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/.exec(part);
      if (named) return `${quoteAnsi(named[1]!)} ${chTypeTextToAnsi(named[2]!, warnings)}`;
      return `${quoteAnsi(`f${idx}`)} ${chTypeTextToAnsi(part, warnings)}`;
    });
    return `ROW(${fields.join(", ")})`;
  }
  return "VARCHAR";
}

function rtToAnsiDdlType(rt: RType, warnings: string[]): string {
  if (rt.kind === "any" || !rt.text) return "VARCHAR";
  const base = chTypeTextToAnsi(rt.text, warnings);
  return rt.nullable ? base : `${base} NOT NULL`;
}

function emitAnsiLiteral(typeText: string, value: unknown): string {
  if (value === null) return "NULL";
  const { inner } = unwrapTypeWrapper(typeText);
  if (inner.startsWith("Array(") && inner.endsWith(")")) {
    if (!Array.isArray(value)) {
      fail("E-VALUE", `Expected array literal for ${inner}.`);
    }
    const itemType = inner.slice(6, -1);
    return `ARRAY[${value.map((el) => emitAnsiLiteral(itemType, el)).join(", ")}]`;
  }
  if (inner === "Bool" || inner === "Boolean") {
    return String(value) === "true" ? "TRUE" : "FALSE";
  }
  if (/^(?:U?Int(?:8|16|32|64|128|256))$/.test(inner)) {
    const s = String(value);
    if (!INT_LITERAL_RE.test(s)) fail("E-VALUE", `Invalid integer literal ${JSON.stringify(s)} for ${inner}.`);
    return s;
  }
  if (inner === "Float32" || inner === "Float64") {
    const s = String(value);
    if (!FINITE_NUMBER_RE.test(s)) {
      fail("E-CAPABILITY", `emitFelderaSql() cannot emit non-finite float literal ${JSON.stringify(s)} in ANSI/Calcite SQL.`);
    }
    return s;
  }
  if (/^Decimal/.test(inner)) {
    const s = String(value);
    if (!FINITE_NUMBER_RE.test(s)) fail("E-VALUE", `Invalid decimal literal ${JSON.stringify(s)} for ${inner}.`);
    return `CAST(${quoteAnsiString(s)} AS ${chTypeTextToAnsi(inner)})`;
  }
  if (inner === "Date" || inner === "Date32") {
    const formatted = civilDate(BigInt(String(value))).text;
    return `DATE ${quoteAnsiString(formatted)}`;
  }
  const dt64 = /^DateTime64\((\d)/.exec(inner);
  if (dt64) {
    const formatted = instantWire(BigInt(String(value)), Number(dt64[1]));
    return `TIMESTAMP ${quoteAnsiString(formatted)}`;
  }
  if (inner === "DateTime" || inner.startsWith("DateTime(")) {
    const formatted = instantWire(BigInt(String(value)), 0);
    return `TIMESTAMP ${quoteAnsiString(formatted)}`;
  }
  return quoteAnsiString(String(value));
}

function durationToIntervalSql(dur: FixedDuration): { readonly sql: string; readonly seconds: number; readonly rounded: boolean } {
  const { seconds, rounded } = nsToCeilSeconds(dur.ns, "duration");
  return { sql: formatIntervalSql(seconds), seconds, rounded };
}

function formatNsIntervalSql(ns: bigint): string {
  if (ns <= 0n) return "INTERVAL '0' SECOND";
  const whole = ns / NS_PER_SECOND;
  const rem = ns % NS_PER_SECOND;
  if (rem === 0n) {
    if (whole <= BigInt(Number.MAX_SAFE_INTEGER)) return formatIntervalSql(Number(whole));
    return `INTERVAL '${whole.toString()}' SECOND`;
  }
  const frac = rem.toString().padStart(9, "0").replace(/0+$/, "");
  return `INTERVAL '${whole.toString()}.${frac}' SECOND`;
}

function bucketExprSql(colSql: string, bucket: Bucket, warnings: string[]): string {
  if (bucket.fill.policy !== "none") {
    fail(
      "E-CAPABILITY",
      `emitFelderaSql() does not support resample({ fill: ${JSON.stringify(bucket.fill.policy)} }); only fill: "none" is supported.`,
    );
  }
  if (bucket.tz && bucket.tz !== "UTC") {
    warnings.push(`resample timezone ${JSON.stringify(bucket.tz)} omitted in ANSI/Calcite TIMESTAMP bucketing (normalize input timestamps to UTC).`);
  }
  if (bucket.every.kind === "calendar") {
    const m = bucket.every.months;
    if (m === 1) return `FLOOR(${colSql} TO MONTH)`;
    if (m === 3) return `FLOOR(${colSql} TO QUARTER)`;
    if (m === 12) return `FLOOR(${colSql} TO YEAR)`;
    fail("E-CAPABILITY", `emitFelderaSql() does not support calendar resample interval of ${m} month(s).`);
  }
  const { seconds, rounded } = nsToCeilSeconds(bucket.every.ns, "resample.every");
  if (rounded) {
    fail("E-CAPABILITY", `emitFelderaSql() requires whole-second resample intervals (got ${bucket.every.ns} ns).`);
  }
  if (seconds === 1) return `FLOOR(${colSql} TO SECOND)`;
  if (seconds === 60) return `FLOOR(${colSql} TO MINUTE)`;
  if (seconds === 3_600) return `FLOOR(${colSql} TO HOUR)`;
  if (seconds === 86_400) return `FLOOR(${colSql} TO DAY)`;
  if (seconds === 604_800) return `FLOOR(${colSql} TO WEEK)`;
  return `DATE_BIN(${formatIntervalSql(seconds)}, ${colSql}, TIMESTAMP '1970-01-01 00:00:00')`;
}

// ---- Feldera / Calcite SQL Emitter -------------------------------------------------------------

const BIN_OPS: Readonly<Record<string, string>> = {
  ADD: "+",
  SUB: "-",
  MUL: "*",
  EQ: "=",
  EQ_NULL_SAFE: "IS NOT DISTINCT FROM",
  NEQ: "<>",
  LT: "<",
  LTE: "<=",
  GT: ">",
  GTE: ">=",
  AND: "AND",
  OR: "OR",
};

const DT_DIFF_UNIT_MAP: Readonly<Record<string, string>> = {
  s: "SECOND",
  second: "SECOND",
  m: "MINUTE",
  minute: "MINUTE",
  h: "HOUR",
  hour: "HOUR",
  d: "DAY",
  day: "DAY",
  w: "WEEK",
  week: "WEEK",
  mo: "MONTH",
  month: "MONTH",
  q: "QUARTER",
  quarter: "QUARTER",
  y: "YEAR",
  year: "YEAR",
};

interface ColEnv {
  readonly resolve: (name: string, side?: "left" | "right") => string;
}

interface EmitterCtx {
  readonly tableNamesByKey: ReadonlyMap<string, string>;
  readonly warnings: string[];
  readonly warnOnce: (msg: string) => void;
  readonly boundFrames: WeakMap<object, readonly Col[]>;
  readonly boundTypes: WeakMap<object, RType | null>;
  readonly nextAlias: (prefix: string) => string;
}

function buildSortKeysSql(keys: readonly SortKey[], env: ColEnv, ctx: EmitterCtx): string {
  return keys
    .map((k) => {
      if (k.collate !== undefined) {
        fail("E-CAPABILITY", `emitFelderaSql() does not support ClickHouse collation ${JSON.stringify(k.collate)}.`);
      }
      const dir = k.dir === "desc" ? "DESC" : "ASC";
      const nulls = k.nulls === "first" ? "NULLS FIRST" : "NULLS LAST";
      return `${emitExpr(k.expr, env, ctx)} ${dir} ${nulls}`;
    })
    .join(", ");
}

function collectWindowAggs(root: Node): readonly Extract<Node, { kind: "agg" }>[] {
  const aggs: Extract<Node, { kind: "agg" }>[] = [];
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length > 0) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const kind = (cur as { kind?: unknown }).kind;
    if (kind === "agg") {
      aggs.push(cur as Extract<Node, { kind: "agg" }>);
      continue;
    }
    if (kind === "window" || kind === "subquery" || kind === "inSubquery" || kind === "lambda") continue;
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) todo.push(cur[i]);
    } else {
      const vals = Object.values(cur as Record<string, unknown>);
      for (let i = vals.length - 1; i >= 0; i--) todo.push(vals[i]);
    }
  }
  return aggs;
}

function emitAggNode(node: Extract<Node, { kind: "agg" }>, env: ColEnv, ctx: EmitterCtx, overClause?: string): string {
  const { kernel, args, options, where, distinct } = node;
  if (kernel === "windowFunnel") {
    fail("E-CAPABILITY", "emitFelderaSql() refuses windowFunnel(): no clean ANSI/Calcite/Feldera DBSP translation exists.");
  }
  const inWindow = overClause !== undefined;
  const over = overClause ? ` ${overClause}` : "";
  const filterClause = where ? ` FILTER (WHERE ${emitExpr(where, env, ctx)})` : "";
  const arg0 = args[0] !== undefined ? emitExpr(args[0], env, ctx) : undefined;
  const arg1 = args[1] !== undefined ? emitExpr(args[1], env, ctx) : undefined;
  const dist = distinct ? "DISTINCT " : "";

  switch (kernel) {
    case "count":
      if (args.length === 0) return `COUNT(*)${filterClause}${over}`;
      return `COUNT(${dist}${arg0!})${filterClause}${over}`;
    case "sum": {
      const expr = `SUM(${dist}${arg0!})${filterClause}${over}`;
      if (options.minCount !== undefined && options.minCount > 0) {
        return `(CASE WHEN COUNT(${dist}${arg0!})${filterClause}${over} >= ${options.minCount} THEN ${expr} ELSE NULL END)`;
      }
      return `COALESCE(${expr}, 0)`;
    }
    case "min":
      return `MIN(${arg0!})${filterClause}${over}`;
    case "max":
      return `MAX(${arg0!})${filterClause}${over}`;
    case "mean":
      return `AVG(${dist}${arg0!})${filterClause}${over}`;
    case "nunique":
      if (options.approx) {
        ctx.warnOnce("nunique({ approx: true }) emitted as exact COUNT(DISTINCT ...) in Feldera/DBSP SQL.");
      }
      return `COUNT(DISTINCT ${arg0!})${filterClause}${over}`;
    case "std": {
      const fn = (options.ddof ?? 1) === 0 ? "STDDEV_POP" : "STDDEV_SAMP";
      return `${fn}(${arg0!})${filterClause}${over}`;
    }
    case "var": {
      const fn = (options.ddof ?? 1) === 0 ? "VAR_POP" : "VAR_SAMP";
      return `${fn}(${arg0!})${filterClause}${over}`;
    }
    case "cov": {
      const fn = (options.ddof ?? 1) === 0 ? "COVAR_POP" : "COVAR_SAMP";
      return `${fn}(${arg0!}, ${arg1!})${filterClause}${over}`;
    }
    case "corr":
      return `CORR(${arg0!}, ${arg1!})${filterClause}${over}`;
    case "wavg": {
      const cond = `(${arg0!} IS NOT NULL AND ${arg1!} IS NOT NULL${where ? ` AND (${emitExpr(where, env, ctx)})` : ""})`;
      return `(SUM(${arg0!} * ${arg1!}) FILTER (WHERE ${cond})${over} / NULLIF(SUM(${arg1!}) FILTER (WHERE ${cond})${over}, 0))`;
    }
    case "any":
      return `ANY_VALUE(${arg0!})${filterClause}${over}`;
    case "groupArray":
      return `ARRAY_AGG(${dist}${arg0!})${filterClause}${over}`;
    case "groupUniqArray":
      return `ARRAY_AGG(DISTINCT ${arg0!})${filterClause}${over}`;
    case "stringAgg":
      return `LISTAGG(${dist}${arg0!}, ${quoteAnsiString(options.sep ?? ",")})${filterClause}${over}`;
    case "argMax":
      return `ARG_MAX(${arg0!}, ${arg1!})${filterClause}${over}`;
    case "argMin":
      return `ARG_MIN(${arg0!}, ${arg1!})${filterClause}${over}`;
    case "first":
      if (inWindow) {
        if (where) {
          const argRt = args[0] ? ctx.boundTypes.get(args[0]) : undefined;
          if (!argRt || argRt.nullable) {
            ctx.warnOnce("Windowed first() with where() uses IGNORE NULLS in ANSI/Calcite SQL, which also skips NULL values in matching rows.");
          }
          return `FIRST_VALUE((CASE WHEN ${emitExpr(where, env, ctx)} THEN ${arg0!} ELSE NULL END)) IGNORE NULLS${over}`;
        }
        return `FIRST_VALUE(${arg0!})${over}`;
      }
      if (options.orderBy && options.orderBy.length === 1) {
        const k = options.orderBy[0]!;
        const fn = k.dir === "asc" ? "ARG_MIN" : "ARG_MAX";
        return `${fn}(${arg0!}, ${emitExpr(k.expr, env, ctx)})${filterClause}`;
      }
      fail("E-CAPABILITY", "emitFelderaSql() supports first() as a group aggregate only with a single orderBy key (or inside a window).");
    case "last":
      if (inWindow) {
        if (where) {
          const argRt = args[0] ? ctx.boundTypes.get(args[0]) : undefined;
          if (!argRt || argRt.nullable) {
            ctx.warnOnce("Windowed last() with where() uses IGNORE NULLS in ANSI/Calcite SQL, which also skips NULL values in matching rows.");
          }
          return `LAST_VALUE((CASE WHEN ${emitExpr(where, env, ctx)} THEN ${arg0!} ELSE NULL END)) IGNORE NULLS${over}`;
        }
        return `LAST_VALUE(${arg0!})${over}`;
      }
      if (options.orderBy && options.orderBy.length === 1) {
        const k = options.orderBy[0]!;
        const fn = k.dir === "asc" ? "ARG_MAX" : "ARG_MIN";
        return `${fn}(${arg0!}, ${emitExpr(k.expr, env, ctx)})${filterClause}`;
      }
      fail("E-CAPABILITY", "emitFelderaSql() supports last() as a group aggregate only with a single orderBy key (or inside a window).");
    case "rowNumber":
      return `ROW_NUMBER()${over}`;
    case "rank":
      return `RANK()${over}`;
    case "denseRank":
      return `DENSE_RANK()${over}`;
    case "ntile":
      return `NTILE(${options.n ?? 1})${over}`;
    case "percentRank":
      return `PERCENT_RANK()${over}`;
    case "cumeDist":
      return `CUME_DIST()${over}`;
    case "nthValue": {
      const n = options.n ?? 1;
      if (inWindow && where) {
        const argRt = args[0] ? ctx.boundTypes.get(args[0]) : undefined;
        if (!argRt || argRt.nullable) {
          ctx.warnOnce("Windowed nthValue() with where() uses IGNORE NULLS in ANSI/Calcite SQL, which also skips NULL values in matching rows.");
        }
        return `NTH_VALUE((CASE WHEN ${emitExpr(where, env, ctx)} THEN ${arg0!} ELSE NULL END), ${n}) IGNORE NULLS${over}`;
      }
      return `NTH_VALUE(${arg0!}, ${n})${over}`;
    }
    default:
      return fail(
        "E-CAPABILITY",
        `emitFelderaSql() does not support aggregate kernel ${kernel}() in ANSI/Calcite/Feldera SQL.`,
      );
  }
}

function emitWindowClause(
  scope: Scope,
  extraOrder: readonly SortKey[] | undefined,
  env: ColEnv,
  ctx: EmitterCtx,
  needsUnboundedFrame = false,
): string {
  const parts: string[] = [];
  const partExprs = scope.by.map((b) => emitExpr(b, env, ctx));
  if (scope.kind === "roll" && scope.frame.kind === "time") {
    const onRt = ctx.boundTypes.get(scope.frame.on);
    if (!onRt || onRt.nullable) {
      partExprs.push(`(CASE WHEN ${emitExpr(scope.frame.on, env, ctx)} IS NULL THEN 1 ELSE 0 END)`);
    }
  }
  if (partExprs.length > 0) {
    parts.push(`PARTITION BY ${partExprs.join(", ")}`);
  }
  if (scope.kind === "over") {
    if (extraOrder && extraOrder.length > 0) {
      parts.push(`ORDER BY ${buildSortKeysSql(extraOrder, env, ctx)}`);
      if (needsUnboundedFrame) {
        parts.push("ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING");
      }
    }
  } else if (scope.kind === "cum") {
    if (scope.orderBy.length > 0) {
      parts.push(`ORDER BY ${buildSortKeysSql(scope.orderBy, env, ctx)}`);
    }
    parts.push("ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW");
  } else {
    const f = scope.frame;
    if (f.kind === "rows") {
      if (f.orderBy.length > 0) {
        parts.push(`ORDER BY ${buildSortKeysSql(f.orderBy, env, ctx)}`);
      }
      const back = f.n <= 1 ? "CURRENT ROW" : `${f.n - 1} PRECEDING`;
      const fwd = f.following !== undefined && f.following > 0 ? `${f.following} FOLLOWING` : "CURRENT ROW";
      parts.push(`ROWS BETWEEN ${back} AND ${fwd}`);
    } else {
      parts.push(`ORDER BY ${emitExpr(f.on, env, ctx)} ASC NULLS LAST`);
      const onRt = ctx.boundTypes.get(f.on);
      const backNs = BigInt(f.length.ns);
      let lowerBound: string;
      if (backNs <= 0n) {
        lowerBound = "CURRENT ROW";
      } else if (f.closed === "right") {
        let tickNs: bigint;
        if (onRt?.kind === "date") {
          tickNs = 86_400_000_000_000n;
        } else if (onRt?.kind === "time") {
          const prec = onRt.precision ?? 0;
          if (prec > 6) {
            ctx.warnOnce("Rolling window closed: 'right' on sub-microsecond DateTime64 adjusted by 1 microsecond for ANSI/Calcite RANGE frame.");
          }
          tickNs = 10n ** BigInt(9 - Math.min(prec, 6));
        } else {
          tickNs = 1_000n;
        }
        const adjNs = backNs > tickNs ? backNs - tickNs : 0n;
        lowerBound = adjNs <= 0n ? "CURRENT ROW" : `${formatNsIntervalSql(adjNs)} PRECEDING`;
      } else {
        const back = durationToIntervalSql(f.length);
        if (back.rounded) ctx.warnOnce(`Window range length rounded up to ${back.sql}.`);
        lowerBound = `${back.sql} PRECEDING`;
      }
      const fwd = f.following !== undefined ? durationToIntervalSql(f.following) : undefined;
      if (fwd?.rounded) ctx.warnOnce(`Window range following rounded up to ${fwd.sql}.`);
      parts.push(`RANGE BETWEEN ${lowerBound} AND ${fwd ? `${fwd.sql} FOLLOWING` : "CURRENT ROW"}`);
    }
  }
  return `OVER (${parts.join(" ")})`;
}

function emitBuiltinNode(node: Extract<Node, { kind: "builtin" }>, env: ColEnv, ctx: EmitterCtx, winScope?: Scope): string {
  const args = node.args.map((a) => emitExpr(a, env, ctx, winScope));
  const a0 = args[0] ?? "";
  const a1 = args[1] ?? "";
  const a2 = args[2] ?? "";

  switch (node.name) {
    case "str.len": return `CHAR_LENGTH(${a0})`;
    case "str.lower": return `LOWER(${a0})`;
    case "str.upper": return `UPPER(${a0})`;
    case "str.trim": return `TRIM(${a0})`;
    case "str.trimLeft": return `LTRIM(${a0})`;
    case "str.trimRight": return `RTRIM(${a0})`;
    case "str.slice":
      return args.length >= 3 ? `SUBSTRING(${a0} FROM ${a1} FOR ${a2})` : `SUBSTRING(${a0} FROM ${a1})`;
    case "str.concat": return `CONCAT(${args.join(", ")})`;
    case "str.concatWs": return `CONCAT_WS(${args.join(", ")})`;
    case "str.replace": return `REPLACE(${a0}, ${a1}, ${a2})`;
    case "str.contains": return `(POSITION(${a1} IN ${a0}) > 0)`;
    case "str.icontains": return `(POSITION(LOWER(${a1}) IN LOWER(${a0})) > 0)`;
    case "str.startsWith": return `(POSITION(${a1} IN ${a0}) = 1)`;
    case "str.endsWith": return `(RIGHT(${a0}, CHAR_LENGTH(${a1})) = ${a1})`;
    case "str.like": return `(${a0} LIKE ${a1})`;
    case "str.ilike": return `(LOWER(${a0}) LIKE LOWER(${a1}))`;
    case "str.position": return `POSITION(${a1} IN ${a0})`;
    case "str.padLeft": return args.length >= 3 ? `LPAD(${a0}, ${a1}, ${a2})` : `LPAD(${a0}, ${a1}, ' ')`;
    case "str.padRight": return args.length >= 3 ? `RPAD(${a0}, ${a1}, ${a2})` : `RPAD(${a0}, ${a1}, ' ')`;
    case "dt.year": return `EXTRACT(YEAR FROM ${a0})`;
    case "dt.month": return `EXTRACT(MONTH FROM ${a0})`;
    case "dt.day": return `EXTRACT(DAY FROM ${a0})`;
    case "dt.hour": return `EXTRACT(HOUR FROM ${a0})`;
    case "dt.minute": return `EXTRACT(MINUTE FROM ${a0})`;
    case "dt.second": return `EXTRACT(SECOND FROM ${a0})`;
    case "dt.quarter": return `EXTRACT(QUARTER FROM ${a0})`;
    case "dt.dayOfWeek": return `EXTRACT(ISODOW FROM ${a0})`;
    case "dt.week": return `EXTRACT(WEEK FROM ${a0})`;
    case "dt.floor":
    case "dt.floorDate": {
      if (!node.options.every) fail("E-CAPABILITY", `emitFelderaSql() requires every option on ${node.name}().`);
      const dummyBucket: Bucket = { on: node.args[0]!, every: node.options.every, label: "left", fill: { policy: "none" }, ...(node.options.tz ? { tz: node.options.tz } : {}) };
      return bucketExprSql(a0, dummyBucket, ctx.warnings);
    }
    case "dt.diff": {
      const rawUnit = String(node.options.unit ?? "s").toLowerCase();
      if (node.options.tz && node.options.tz !== "UTC") {
        ctx.warnOnce(`dt.diff timezone ${JSON.stringify(node.options.tz)} omitted in ANSI/Calcite TIMESTAMPDIFF (normalize input timestamps to UTC).`);
      }
      if (rawUnit === "ms" || rawUnit === "millisecond") {
        return `(CAST(TIMESTAMPDIFF(MICROSECOND, ${a1}, ${a0}) AS DOUBLE) / 1000.0)`;
      }
      if (rawUnit === "us" || rawUnit === "microsecond") {
        return `CAST(TIMESTAMPDIFF(MICROSECOND, ${a1}, ${a0}) AS DOUBLE)`;
      }
      if (rawUnit === "ns" || rawUnit === "nanosecond") {
        ctx.warnOnce("dt.diff('ns') uses microsecond precision in ANSI/Calcite TIMESTAMPDIFF.");
        return `(CAST(TIMESTAMPDIFF(MICROSECOND, ${a1}, ${a0}) AS DOUBLE) * 1000.0)`;
      }
      const mapped = DT_DIFF_UNIT_MAP[rawUnit];
      if (!mapped) {
        fail("E-CAPABILITY", `emitFelderaSql() does not support dt.diff unit ${JSON.stringify(rawUnit)}.`);
      }
      return `TIMESTAMPDIFF(${mapped}, ${a1}, ${a0})`;
    }
    case "round": return args.length >= 2 ? `ROUND(${a0}, ${a1})` : `ROUND(${a0})`;
    case "floor": return `FLOOR(${a0})`;
    case "ceil": return `CEIL(${a0})`;
    case "sign": return `SIGN(${a0})`;
    case "ln": return `LN(${a0})`;
    case "log10": return `LOG10(${a0})`;
    case "exp": return `EXP(${a0})`;
    case "sqrt": return `SQRT(${a0})`;
    case "coalesce": return `COALESCE(${args.join(", ")})`;
    case "greatest": return `GREATEST(${args.join(", ")})`;
    case "least": return `LEAST(${args.join(", ")})`;
    case "nullIf": return `NULLIF(${a0}, ${a1})`;
    case "clamp": return `LEAST(GREATEST(${a0}, ${a1}), ${a2})`;
    case "arr.len": return `CARDINALITY(${a0})`;
    case "arr.at": return `${a0}[${a1}]`;
    case "arr.contains": return `ARRAY_CONTAINS(${a0}, ${a1})`;
    case "map.len": return `CARDINALITY(${a0})`;
    case "addDays": return `(${a0} + ${a1} * INTERVAL '1' DAY)`;
    case "addWeeks": return `(${a0} + ${a1} * INTERVAL '7' DAY)`;
    case "addMonths": return `TIMESTAMPADD(MONTH, ${a1}, ${a0})`;
    case "addYears": return `TIMESTAMPADD(YEAR, ${a1}, ${a0})`;
    case "startOfMonth": return `FLOOR(${a0} TO MONTH)`;
    case "startOfQuarter": return `FLOOR(${a0} TO QUARTER)`;
    case "startOfYear": return `FLOOR(${a0} TO YEAR)`;
    case "startOfWeek": return `FLOOR(${a0} TO WEEK)`;
    case "unbrand": return a0;
    default:
      return fail(
        "E-CAPABILITY",
        `emitFelderaSql() does not have an ANSI/Calcite/Feldera translation for builtin ${node.name}().`,
      );
  }
}

function emitExpr(node: Node, env: ColEnv, ctx: EmitterCtx, winScope?: Scope): string {
  switch (node.kind) {
    case "col":
      return env.resolve(node.name, node.side);
    case "lit":
      return emitAnsiLiteral(node.type, node.value);
    case "param":
      fail(
        "E-CAPABILITY",
        `emitFelderaSql() refuses unbound query parameter ${JSON.stringify(node.name)}: Feldera materialized views forbid query parameters.`,
      );
    case "relativeTime":
      fail(
        "E-CAPABILITY",
        "emitFelderaSql() refuses relative time (ago()/now()): streaming materialized views require deterministic event-time expressions.",
      );
    case "raw":
      fail(
        "E-CAPABILITY",
        "emitFelderaSql() refuses rawSql(): arbitrary ClickHouse SQL cannot be safely emitted as ANSI/Calcite Feldera SQL.",
      );
    case "dictGet":
      fail(
        "E-CAPABILITY",
        `emitFelderaSql() refuses dictGet(${JSON.stringify(node.dictionary)}, ${JSON.stringify(node.attribute)}): ClickHouse dictionaries have no ANSI/Feldera equivalent.`,
      );
    case "geo":
      fail(
        "E-CAPABILITY",
        `emitFelderaSql() refuses geo.${node.op}(): ClickHouse geospatial/H3 functions have no ANSI/Feldera SQL equivalent.`,
      );
    case "call":
    case "aggCall":
      fail(
        "E-CAPABILITY",
        `emitFelderaSql() refuses ClickHouse-specific server function ${node.fn}() (${node.kind}): no clean ANSI/Calcite translation exists.`,
      );
    case "unary": {
      const inner = emitExpr(node.arg, env, ctx, winScope);
      switch (node.op) {
        case "NOT": return `(NOT ${inner})`;
        case "IS_NULL": return `(${inner} IS NULL)`;
        case "NEG": return `(-${inner})`;
        case "ABS": return `ABS(${inner})`;
        case "NAN_TO_NULL":
        case "IS_NAN":
        case "IS_FINITE":
        case "IS_INFINITE":
        case "FINITE_OR_NULL":
          return fail(
            "E-CAPABILITY",
            `emitFelderaSql() does not support ClickHouse float predicate ${node.op} in ANSI/Calcite SQL.`,
          );
      }
    }
    case "bin": {
      const lhs = emitExpr(node.lhs, env, ctx, winScope);
      const rhs = emitExpr(node.rhs, env, ctx, winScope);
      if (node.op === "POW") return `POWER(${lhs}, ${rhs})`;
      if (node.op === "DIV") {
        return `(CAST(${lhs} AS DOUBLE) / NULLIF(CAST(${rhs} AS DOUBLE), 0))`;
      }
      if (node.op === "INT_DIV_OR_NULL") {
        const isFloat =
          ctx.boundTypes.get(node)?.kind === "float"
          || ctx.boundTypes.get(node.lhs)?.kind === "float"
          || ctx.boundTypes.get(node.rhs)?.kind === "float";
        if (isFloat) {
          return `(CASE WHEN ${rhs} = 0 THEN NULL ELSE FLOOR(CAST(${lhs} AS DOUBLE) / CAST(${rhs} AS DOUBLE)) END)`;
        }
        return `(CASE WHEN ${rhs} = 0 THEN NULL ELSE CAST(FLOOR(CAST(${lhs} AS DOUBLE) / CAST(${rhs} AS DOUBLE)) AS BIGINT) END)`;
      }
      if (node.op === "MOD_OR_NULL") {
        const isFloat =
          ctx.boundTypes.get(node)?.kind === "float"
          || ctx.boundTypes.get(node.lhs)?.kind === "float"
          || ctx.boundTypes.get(node.rhs)?.kind === "float";
        if (isFloat) {
          return `(CASE WHEN ${rhs} = 0 THEN NULL ELSE (CAST(${lhs} AS DOUBLE) - CAST(${rhs} AS DOUBLE) * FLOOR(CAST(${lhs} AS DOUBLE) / CAST(${rhs} AS DOUBLE))) END)`;
        }
        return `(CASE WHEN ${rhs} = 0 THEN NULL WHEN MOD(${lhs}, ${rhs}) <> 0 AND ((MOD(${lhs}, ${rhs}) < 0 AND ${rhs} > 0) OR (MOD(${lhs}, ${rhs}) > 0 AND ${rhs} < 0)) THEN (MOD(${lhs}, ${rhs}) + ${rhs}) ELSE MOD(${lhs}, ${rhs}) END)`;
      }
      const op = BIN_OPS[node.op];
      if (!op) fail("E-CAPABILITY", `emitFelderaSql() does not support binary operator ${node.op}.`);
      return `(${lhs} ${op} ${rhs})`;
    }
    case "decimalDiv": {
      const num = emitExpr(node.num, env, ctx, winScope);
      const den = emitExpr(node.den, env, ctx, winScope);
      if (node.rounding === "truncate") {
        ctx.warnOnce("decimalDiv truncation rounding may follow target Feldera/Calcite rounding mode.");
      }
      return `CAST(${num} / NULLIF(${den}, 0) AS DECIMAL(38, ${node.scale}))`;
    }
    case "cast":
      return `CAST(${emitExpr(node.arg, env, ctx, winScope)} AS ${chTypeTextToAnsi(node.to, ctx.warnings)})`;
    case "as":
      return emitExpr(node.arg, env, ctx, winScope);
    case "case": {
      const parts = node.branches.map(([w, th]) => `WHEN ${emitExpr(w, env, ctx, winScope)} THEN ${emitExpr(th, env, ctx, winScope)}`);
      const els = node.otherwise !== null ? ` ELSE ${emitExpr(node.otherwise, env, ctx, winScope)}` : "";
      return `(CASE ${parts.join(" ")}${els} END)`;
    }
    case "in": {
      const arg = emitExpr(node.arg, env, ctx, winScope);
      if (node.values.length === 0) return "FALSE";
      return `(${arg} IN (${node.values.map((v) => emitExpr(v, env, ctx, winScope)).join(", ")}))`;
    }
    case "at":
      return `${emitExpr(node.base, env, ctx, winScope)}[${emitExpr(node.key, env, ctx, winScope)}]`;
    case "builtin":
      return emitBuiltinNode(node, env, ctx, winScope);
    case "agg": {
      if (winScope !== undefined) {
        const extraOrder = winScope.kind === "over" ? node.options.orderBy : undefined;
        const needsUnbounded =
          winScope.kind === "over" && (node.kernel === "first" || node.kernel === "last" || node.kernel === "nthValue");
        const winClause = emitWindowClause(winScope, extraOrder, env, ctx, needsUnbounded);
        return emitAggNode(node, env, ctx, winClause);
      }
      return emitAggNode(node, env, ctx, undefined);
    }
    case "window": {
      const bodySql = emitExpr(node.body, env, ctx, node.scope);
      if (node.scope.kind !== "roll") return bodySql;

      const guards: string[] = [];
      if (node.scope.frame.kind === "time") {
        guards.push(`${emitExpr(node.scope.frame.on, env, ctx)} IS NOT NULL`);
      }
      if (node.scope.minPeriods > 0) {
        const baseWinClause = emitWindowClause(node.scope, undefined, env, ctx, false);
        const leafAggs = collectWindowAggs(node.body);
        const sampleConds: string[] = [];
        for (const agg of leafAggs) {
          if (agg.where) sampleConds.push(`(${emitExpr(agg.where, env, ctx)})`);
          for (const a of agg.args) sampleConds.push(`(${emitExpr(a, env, ctx)} IS NOT NULL)`);
        }
        let countExpr: string;
        if (sampleConds.length === 0) {
          countExpr = `COUNT(*) ${baseWinClause}`;
        } else if (leafAggs.length === 1 && !leafAggs[0]!.where && leafAggs[0]!.args.length === 1) {
          countExpr = `COUNT(${emitExpr(leafAggs[0]!.args[0]!, env, ctx)}) ${baseWinClause}`;
        } else {
          countExpr = `COUNT(*) FILTER (WHERE ${sampleConds.join(" AND ")}) ${baseWinClause}`;
        }
        guards.push(`${countExpr} >= ${node.scope.minPeriods}`);
      }
      if (guards.length > 0) {
        return `(CASE WHEN ${guards.join(" AND ")} THEN ${bodySql} ELSE NULL END)`;
      }
      return bodySql;
    }
    case "shift": {
      const fn = node.n >= 0 ? "LAG" : "LEAD";
      const dist = Math.abs(node.n);
      const arg = emitExpr(node.arg, env, ctx);
      if (node.n === 0) return arg;
      const parts: string[] = [];
      if (node.by.length > 0) parts.push(`PARTITION BY ${node.by.map((b) => emitExpr(b, env, ctx)).join(", ")}`);
      if (node.orderBy.length > 0) parts.push(`ORDER BY ${buildSortKeysSql(node.orderBy, env, ctx)}`);
      return `${fn}(${arg}, ${dist}) OVER (${parts.join(" ")})`;
    }
    case "subquery": {
      const sub = emitPlanNode(node.plan, ctx);
      return `(${sub.sql})`;
    }
    case "inSubquery": {
      const sub = emitPlanNode(node.plan, ctx);
      return `(${emitExpr(node.arg, env, ctx, winScope)} IN (${sub.sql}))`;
    }
    case "lambda":
    case "var":
      return fail("E-CAPABILITY", `emitFelderaSql() does not support standalone ${node.kind} expressions in ANSI/Calcite SQL.`);
  }
}

interface EmittedPlan {
  readonly sql: string;
  readonly cols: readonly string[];
}

function makeEnv(alias: string, cols: readonly string[]): ColEnv {
  const colSet = new Set(cols);
  const qAlias = quoteAnsi(alias);
  return {
    resolve: (name: string) => {
      if (colSet.has(name)) return `${qAlias}.${quoteAnsi(name)}`;
      return quoteAnsi(name);
    },
  };
}

function inferColsFromNode(node: PlanNode, ctx: EmitterCtx): readonly string[] {
  const bound = ctx.boundFrames.get(node);
  if (bound && bound.length > 0) return bound.map((c) => c.name);
  return [];
}

function emitPlanNode(node: PlanNode, ctx: EmitterCtx): EmittedPlan {
  switch (node.kind) {
    case "annotate":
    case "expect":
      return emitPlanNode(node.source, ctx);

    case "scan": {
      if (node.sample !== undefined) {
        fail("E-CAPABILITY", "emitFelderaSql() refuses sample() scans: sampling has no deterministic streaming DBSP equivalent.");
      }
      if (node.final) {
        ctx.warnOnce(`Scan ${node.database}.${node.table} uses ClickHouse FINAL; ensure Feldera source deduplicates by primary key.`);
      }
      const key = sourceKey(node.database, node.table);
      const tableName = ctx.tableNamesByKey.get(key) ?? node.table;
      const cols = inferColsFromNode(node, ctx);
      const selectList = cols.length > 0 ? cols.map((c) => quoteAnsi(c)).join(", ") : "*";
      return { sql: `SELECT ${selectList} FROM ${quoteAnsi(tableName)}`, cols };
    }

    case "rawQuery":
      return fail("E-CAPABILITY", "emitFelderaSql() refuses rawQuery(): arbitrary ClickHouse SQL cannot be emitted as ANSI/Calcite SQL.");

    case "view":
    case "inline":
      return fail("E-CAPABILITY", `emitFelderaSql() does not support ${node.kind} source nodes.`);

    case "filter": {
      const src = emitPlanNode(node.source, ctx);
      const a = ctx.nextAlias("_chdf_f");
      const env = makeEnv(a, src.cols);
      const selectCols = src.cols.length > 0 ? src.cols.map((c) => `${quoteAnsi(a)}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ") : "*";
      const hasQualify = node.predicates.some(exprHasWindowOrShift);
      if (!hasQualify) {
        const whereSql = node.predicates.map((p) => emitExpr(p, env, ctx)).join(" AND ");
        return { sql: `SELECT ${selectCols} FROM (${src.sql}) AS ${quoteAnsi(a)} WHERE ${whereSql}`, cols: src.cols };
      }
      // Compile qualify() window predicates via derived column subquery + outer WHERE (portable ANSI/Calcite/Feldera).
      const qualAlias = ctx.nextAlias("_chdf_q");
      const projParts =
        src.cols.length > 0
          ? src.cols.map((c) => `${quoteAnsi(a)}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`)
          : [`${quoteAnsi(a)}.*`];
      const condCols: string[] = [];
      for (const pred of node.predicates) {
        const pCol = ctx.nextAlias("_chdf_qual");
        projParts.push(`${emitExpr(pred, env, ctx)} AS ${quoteAnsi(pCol)}`);
        condCols.push(pCol);
      }
      const outerCols = src.cols.length > 0 ? src.cols.map((c) => `${quoteAnsi(qualAlias)}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ") : "*";
      const outerWhere = condCols.map((c) => `${quoteAnsi(qualAlias)}.${quoteAnsi(c)}`).join(" AND ");
      return {
        sql: `SELECT ${outerCols} FROM (SELECT ${projParts.join(", ")} FROM (${src.sql}) AS ${quoteAnsi(a)}) AS ${quoteAnsi(qualAlias)} WHERE ${outerWhere}`,
        cols: src.cols,
      };
    }

    case "project": {
      const src = emitPlanNode(node.source, ctx);
      const a = ctx.nextAlias("_chdf_p");
      const env = makeEnv(a, src.cols);
      if (node.mode === "select") {
        const exprs = node.exprs.map(([name, ex]) => `${emitExpr(ex, env, ctx)} AS ${quoteAnsi(name)}`);
        return {
          sql: `SELECT ${exprs.join(", ")} FROM (${src.sql}) AS ${quoteAnsi(a)}`,
          cols: node.exprs.map(([name]) => name),
        };
      }
      const overrideMap = new Map<string, Node>(node.exprs);
      const outCols: string[] = [];
      const projSql: string[] = [];
      for (const col of src.cols) {
        outCols.push(col);
        const ov = overrideMap.get(col);
        if (ov !== undefined) {
          projSql.push(`${emitExpr(ov, env, ctx)} AS ${quoteAnsi(col)}`);
          overrideMap.delete(col);
        } else {
          projSql.push(`${quoteAnsi(a)}.${quoteAnsi(col)} AS ${quoteAnsi(col)}`);
        }
      }
      for (const [name, ex] of overrideMap) {
        outCols.push(name);
        projSql.push(`${emitExpr(ex, env, ctx)} AS ${quoteAnsi(name)}`);
      }
      return {
        sql: `SELECT ${projSql.join(", ")} FROM (${src.sql}) AS ${quoteAnsi(a)}`,
        cols: outCols,
      };
    }

    case "drop": {
      const src = emitPlanNode(node.source, ctx);
      const dropSet = new Set(node.names);
      const cols = src.cols.filter((c) => !dropSet.has(c));
      const a = ctx.nextAlias("_chdf_dr");
      const sel = cols.length > 0 ? cols.map((c) => `${quoteAnsi(a)}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ") : "*";
      return { sql: `SELECT ${sel} FROM (${src.sql}) AS ${quoteAnsi(a)}`, cols };
    }

    case "rename": {
      const src = emitPlanNode(node.source, ctx);
      const map = new Map(node.pairs);
      const a = ctx.nextAlias("_chdf_rn");
      const outCols: string[] = [];
      const sel: string[] = [];
      for (const col of src.cols) {
        const next = map.get(col) ?? col;
        outCols.push(next);
        sel.push(`${quoteAnsi(a)}.${quoteAnsi(col)} AS ${quoteAnsi(next)}`);
      }
      return { sql: `SELECT ${sel.length > 0 ? sel.join(", ") : "*"} FROM (${src.sql}) AS ${quoteAnsi(a)}`, cols: outCols };
    }

    case "aggregate": {
      const src = emitPlanNode(node.source, ctx);
      const a = ctx.nextAlias("_chdf_g");
      const env = makeEnv(a, src.cols);
      const selectParts: string[] = [];
      const groupParts: string[] = [];
      const outCols: string[] = [];
      const whereParts: string[] = [];

      if (node.bucket) {
        const bSql = bucketExprSql(emitExpr(node.bucket.on, env, ctx), node.bucket, ctx.warnings);
        const bName = node.bucket.on.kind === "col" ? node.bucket.on.name : "_bucket";
        selectParts.push(`${bSql} AS ${quoteAnsi(bName)}`);
        groupParts.push(bSql);
        outCols.push(bName);
        whereParts.push(`${emitExpr(node.bucket.on, env, ctx)} IS NOT NULL`);
      }

      for (const [kName, kExpr] of node.keys) {
        const kSql = emitExpr(kExpr, env, ctx);
        selectParts.push(`${kSql} AS ${quoteAnsi(kName)}`);
        groupParts.push(kSql);
        outCols.push(kName);
        if (node.dropNullKeys) whereParts.push(`${kSql} IS NOT NULL`);
      }

      for (const [mName, mExpr] of node.measures) {
        selectParts.push(`${emitExpr(mExpr, env, ctx)} AS ${quoteAnsi(mName)}`);
        outCols.push(mName);
      }

      const whereSql = whereParts.length > 0 ? ` WHERE ${whereParts.join(" AND ")}` : "";
      let groupSql = "";
      if (groupParts.length > 0) {
        if (node.modifier === "rollup") groupSql = ` GROUP BY ROLLUP (${groupParts.join(", ")})`;
        else if (node.modifier === "cube") groupSql = ` GROUP BY CUBE (${groupParts.join(", ")})`;
        else groupSql = ` GROUP BY ${groupParts.join(", ")}`;
      }
      return {
        sql: `SELECT ${selectParts.join(", ")} FROM (${src.sql}) AS ${quoteAnsi(a)}${whereSql}${groupSql}`,
        cols: outCols,
      };
    }

    case "distinct": {
      const src = emitPlanNode(node.source, ctx);
      const a = ctx.nextAlias("_chdf_d");
      const sel = src.cols.length > 0 ? src.cols.map((c) => `${quoteAnsi(a)}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ") : "*";
      return { sql: `SELECT DISTINCT ${sel} FROM (${src.sql}) AS ${quoteAnsi(a)}`, cols: src.cols };
    }

    case "sort": {
      const src = emitPlanNode(node.source, ctx);
      const a = ctx.nextAlias("_chdf_s");
      const env = makeEnv(a, src.cols);
      const sel = src.cols.length > 0 ? src.cols.map((c) => `${quoteAnsi(a)}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ") : "*";
      const orderSql = buildSortKeysSql(node.keys, env, ctx);
      return { sql: `SELECT ${sel} FROM (${src.sql}) AS ${quoteAnsi(a)} ORDER BY ${orderSql}`, cols: src.cols };
    }

    case "limit": {
      let inner = node.source;
      while (inner.kind === "annotate" || inner.kind === "expect") inner = inner.source;
      const src = emitPlanNode(node.source, ctx);
      const offSql = node.offset > 0 ? ` OFFSET ${node.offset}` : "";
      if (inner.kind === "sort" || !src.cols.length) {
        return { sql: `${src.sql} LIMIT ${node.n}${offSql}`, cols: src.cols };
      }
      const a = ctx.nextAlias("_chdf_lim");
      const sel = src.cols.map((c) => `${quoteAnsi(a)}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ");
      return { sql: `SELECT ${sel} FROM (${src.sql}) AS ${quoteAnsi(a)} LIMIT ${node.n}${offSql}`, cols: src.cols };
    }

    case "limitBy": {
      let inner = node.source;
      while (inner.kind === "annotate" || inner.kind === "expect") inner = inner.source;
      const sortKeys = inner.kind === "sort" ? inner.keys : undefined;
      const src = emitPlanNode(inner.kind === "sort" ? inner.source : node.source, ctx);
      const a = ctx.nextAlias("_chdf_lb");
      const w = ctx.nextAlias("_chdf_lb_w");
      const rn = ctx.nextAlias("_chdf_rn");
      const env = makeEnv(a, src.cols);
      const part = node.by.map((b) => `${quoteAnsi(a)}.${quoteAnsi(b)}`).join(", ");
      const partClause = node.by.length > 0 ? `PARTITION BY ${part} ` : "";
      const orderBy = sortKeys
        ? `ORDER BY ${buildSortKeysSql(sortKeys, env, ctx)}`
        : node.by.length > 0
          ? `ORDER BY ${part}`
          : `ORDER BY ${src.cols.length > 0 ? `${quoteAnsi(a)}.${quoteAnsi(src.cols[0]!)}` : "1"}`;
      const innerCols = src.cols.length > 0 ? src.cols.map((c) => `${quoteAnsi(a)}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ") : `${quoteAnsi(a)}.*`;
      const outerCols = src.cols.length > 0 ? src.cols.map((c) => `${quoteAnsi(w)}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ") : "*";
      const whereSql = node.offset > 0
        ? `${quoteAnsi(w)}.${quoteAnsi(rn)} > ${node.offset} AND ${quoteAnsi(w)}.${quoteAnsi(rn)} <= ${node.offset + node.n}`
        : `${quoteAnsi(w)}.${quoteAnsi(rn)} <= ${node.n}`;
      return {
        sql: `SELECT ${outerCols} FROM (SELECT ${innerCols}, ROW_NUMBER() OVER (${partClause}${orderBy}) AS ${quoteAnsi(rn)} FROM (${src.sql}) AS ${quoteAnsi(a)}) AS ${quoteAnsi(w)} WHERE ${whereSql}`,
        cols: src.cols,
      };
    }

    case "latestBy": {
      const src = emitPlanNode(node.source, ctx);
      const a = ctx.nextAlias("_chdf_lt");
      const w = ctx.nextAlias("_chdf_lt_w");
      const rn = ctx.nextAlias("_chdf_rn");
      const env = makeEnv(a, src.cols);
      const part = node.key.map((k) => emitExpr(k, env, ctx)).join(", ");
      const partClause = node.key.length > 0 ? `PARTITION BY ${part} ` : "";
      // latestBy keeps the last row per key under orderBy (invert both dir and nulls for ROW_NUMBER() = 1).
      const invOrder = node.orderBy.map((k) => ({
        ...k,
        dir: k.dir === "asc" ? ("desc" as const) : ("asc" as const),
        nulls: k.nulls === "first" ? ("last" as const) : ("first" as const),
      }));
      const orderSql = buildSortKeysSql(invOrder, env, ctx);
      const innerCols = src.cols.length > 0 ? src.cols.map((c) => `${quoteAnsi(a)}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ") : `${quoteAnsi(a)}.*`;
      const outerCols = src.cols.length > 0 ? src.cols.map((c) => `${quoteAnsi(w)}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ") : "*";
      return {
        sql: `SELECT ${outerCols} FROM (SELECT ${innerCols}, ROW_NUMBER() OVER (${partClause}ORDER BY ${orderSql}) AS ${quoteAnsi(rn)} FROM (${src.sql}) AS ${quoteAnsi(a)}) AS ${quoteAnsi(w)} WHERE ${quoteAnsi(w)}.${quoteAnsi(rn)} = 1`,
        cols: src.cols,
      };
    }

    case "join": {
      const left = emitPlanNode(node.left, ctx);
      const right = emitPlanNode(node.right, ctx);
      const la = ctx.nextAlias("_chdf_l");
      const ra = ctx.nextAlias("_chdf_r");
      const ql = quoteAnsi(la);
      const qr = quoteAnsi(ra);
      const leftSet = new Set(left.cols);
      const rightSet = new Set(right.cols);
      const eqOp = node.nullsEqual ? "IS NOT DISTINCT FROM" : "=";
      const env: ColEnv = {
        resolve: (name, side) => {
          if (side === "left") return `${ql}.${quoteAnsi(name)}`;
          if (side === "right") return `${qr}.${quoteAnsi(name)}`;
          if (leftSet.has(name)) return `${ql}.${quoteAnsi(name)}`;
          if (rightSet.has(name)) return `${qr}.${quoteAnsi(name)}`;
          return quoteAnsi(name);
        },
      };
      const conds = [
        ...node.on.map((k) => `${ql}.${quoteAnsi(k)} ${eqOp} ${qr}.${quoteAnsi(k)}`),
        ...node.where.map((p) => emitExpr(p, env, ctx)),
      ];

      if (node.how === "semi" || node.how === "anti") {
        const kw = node.how === "semi" ? "EXISTS" : "NOT EXISTS";
        const sel = left.cols.length > 0 ? left.cols.map((c) => `${ql}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ") : `${ql}.*`;
        const subWhere = conds.length > 0 ? ` WHERE ${conds.join(" AND ")}` : "";
        return {
          sql: `SELECT ${sel} FROM (${left.sql}) AS ${ql} WHERE ${kw} (SELECT 1 FROM (${right.sql}) AS ${qr}${subWhere})`,
          cols: left.cols,
        };
      }

      const onSet = new Set(node.on);
      const outCols: string[] = [];
      const projSql: string[] = [];
      const mergeKnownAt = node.knownAt;
      const mergeRecordedAt = node.recordedAt;
      for (const c of left.cols) {
        outCols.push(c);
        if (mergeKnownAt && c === mergeKnownAt[0]) {
          const lCol = `${ql}.${quoteAnsi(mergeKnownAt[0])}`;
          const rCol = `${qr}.${quoteAnsi(mergeKnownAt[1])}`;
          projSql.push(`(CASE WHEN ${lCol} IS NULL THEN ${rCol} WHEN ${rCol} IS NULL THEN ${lCol} WHEN ${lCol} >= ${rCol} THEN ${lCol} ELSE ${rCol} END) AS ${quoteAnsi(c)}`);
        } else if (mergeRecordedAt && c === mergeRecordedAt[0]) {
          const lCol = `${ql}.${quoteAnsi(mergeRecordedAt[0])}`;
          const rCol = `${qr}.${quoteAnsi(mergeRecordedAt[1])}`;
          projSql.push(`(CASE WHEN ${lCol} IS NULL THEN ${rCol} WHEN ${rCol} IS NULL THEN ${lCol} WHEN ${lCol} >= ${rCol} THEN ${lCol} ELSE ${rCol} END) AS ${quoteAnsi(c)}`);
        } else if (node.how === "full" && onSet.has(c)) {
          projSql.push(`COALESCE(${ql}.${quoteAnsi(c)}, ${qr}.${quoteAnsi(c)}) AS ${quoteAnsi(c)}`);
        } else {
          projSql.push(`${ql}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`);
        }
      }
      for (const c of right.cols) {
        if (onSet.has(c)) continue;
        const outName = leftSet.has(c) ? `${c}${node.rightSuffix}` : c;
        outCols.push(outName);
        projSql.push(`${qr}.${quoteAnsi(c)} AS ${quoteAnsi(outName)}`);
      }
      const joinKw =
        node.how === "inner" ? "INNER JOIN"
          : node.how === "left" ? "LEFT OUTER JOIN"
            : node.how === "full" ? "FULL OUTER JOIN"
              : "CROSS JOIN";
      const onClause = node.how === "cross" ? "" : ` ON ${conds.length > 0 ? conds.join(" AND ") : "TRUE"}`;
      return {
        sql: `SELECT ${projSql.join(", ")} FROM (${left.sql}) AS ${ql} ${joinKw} (${right.sql}) AS ${qr}${onClause}`,
        cols: outCols,
      };
    }

    case "asofJoin": {
      if (node.recordedAt && "left" in node.recordedAt) {
        fail(
          "E-CAPABILITY",
          "emitFelderaSql() does not support per-row bitemporal asofJoin({ recordedAt: [left, right] }): ANSI/Calcite ASOF JOIN allows only a single time inequality in MATCH_CONDITION.",
        );
      }
      const left = emitPlanNode(node.left, ctx);
      const right = emitPlanNode(node.right, ctx);
      let rightSql = right.sql;
      if (node.recordedAt && "cutoff" in node.recordedAt) {
        const recAlias = ctx.nextAlias("_chdf_rec");
        const qRec = quoteAnsi(recAlias);
        const recEnv = makeEnv(recAlias, right.cols);
        const recCmp = node.recordedAt.allowExact ? ">=" : ">";
        const recSel = right.cols.length > 0 ? right.cols.map((c) => `${qRec}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`).join(", ") : "*";
        rightSql = `SELECT ${recSel} FROM (${right.sql}) AS ${qRec} WHERE ${emitExpr(node.recordedAt.cutoff, recEnv, ctx)} ${recCmp} ${qRec}.${quoteAnsi(node.recordedAt.right)}`;
      }
      const la = ctx.nextAlias("_chdf_al");
      const ra = ctx.nextAlias("_chdf_ar");
      const ql = quoteAnsi(la);
      const qr = quoteAnsi(ra);
      const leftSet = new Set(left.cols);
      const onSet = new Set(node.on);

      const cmp =
        node.direction === "backward"
          ? node.allowExact ? ">=" : ">"
          : node.allowExact ? "<=" : "<";
      const lTime = `${ql}.${quoteAnsi(node.time[0])}`;
      const rTime = `${qr}.${quoteAnsi(node.time[1])}`;
      const matchCond = `${lTime} ${cmp} ${rTime}`;

      let inTol: string | undefined;
      if (node.tolerance !== null) {
        const tol = durationToIntervalSql(node.tolerance);
        if (tol.rounded) ctx.warnOnce(`asofJoin tolerance rounded up to ${tol.sql}.`);
        inTol =
          node.direction === "backward"
            ? `(${rTime} IS NOT NULL AND ${rTime} >= (${lTime} - ${tol.sql}))`
            : `(${rTime} IS NOT NULL AND ${rTime} <= (${lTime} + ${tol.sql}))`;
      }
      if (node.tieBreak !== "unique" && node.tieBreak.length > 0) {
        ctx.warnOnce("asofJoin tieBreak ordering is not directly encoded in ANSI ASOF JOIN syntax; verify right-side uniqueness.");
      }

      const outCols: string[] = [];
      const projSql: string[] = [];
      for (const c of left.cols) {
        outCols.push(c);
        projSql.push(`${ql}.${quoteAnsi(c)} AS ${quoteAnsi(c)}`);
      }
      for (const c of right.cols) {
        if (onSet.has(c)) continue;
        const outName = leftSet.has(c) ? `${c}${node.rightSuffix}` : c;
        outCols.push(outName);
        if (node.how === "left" && inTol !== undefined) {
          projSql.push(`(CASE WHEN ${inTol} THEN ${qr}.${quoteAnsi(c)} ELSE NULL END) AS ${quoteAnsi(outName)}`);
        } else {
          projSql.push(`${qr}.${quoteAnsi(c)} AS ${quoteAnsi(outName)}`);
        }
      }
      if (node.validate) {
        const rightEnv: ColEnv = {
          resolve: (name, side) => (side === "left" ? `${ql}.${quoteAnsi(name)}` : `${qr}.${quoteAnsi(name)}`),
        };
        const validPred = emitExpr(node.validate.valid, rightEnv, ctx);
        const hasMatch = inTol !== undefined ? inTol : `(${rTime} IS NOT NULL)`;
        const statusSql =
          node.how === "inner"
            ? `(CASE WHEN (${validPred}) THEN 'valid' ELSE 'invalid' END)`
            : `(CASE WHEN NOT ${hasMatch} THEN 'unmatched' WHEN (${validPred}) THEN 'valid' ELSE 'invalid' END)`;
        outCols.push(node.validate.statusAs);
        projSql.push(`${statusSql} AS ${quoteAnsi(node.validate.statusAs)}`);
      }
      const joinKw = node.how === "left" ? "LEFT ASOF JOIN" : "ASOF JOIN";
      const onClause = node.on.length > 0
        ? ` ON ${node.on.map((k) => `${ql}.${quoteAnsi(k)} = ${qr}.${quoteAnsi(k)}`).join(" AND ")}`
        : " ON TRUE";
      const whereClause = node.how === "inner" && inTol !== undefined ? ` WHERE ${inTol}` : "";
      return {
        sql: `SELECT ${projSql.join(", ")} FROM (${left.sql}) AS ${ql} ${joinKw} (${rightSql}) AS ${qr} MATCH_CONDITION (${matchCond})${onClause}${whereClause}`,
        cols: outCols,
      };
    }

    case "union": {
      if (node.inputs.length === 0) fail("E-IR", "union node has no inputs.");
      const emitted = node.inputs.map((inp) => emitPlanNode(inp, ctx));
      if (!node.byName) {
        return {
          sql: emitted.map((e) => `(${e.sql})`).join(" UNION ALL "),
          cols: emitted[0]!.cols,
        };
      }
      const allCols: string[] = [];
      const seen = new Set<string>();
      for (const e of emitted) {
        for (const c of e.cols) {
          if (!seen.has(c)) {
            seen.add(c);
            allCols.push(c);
          }
        }
      }
      const aligned = emitted.map((e) => {
        const have = new Set(e.cols);
        const a = ctx.nextAlias("_chdf_u");
        const qa = quoteAnsi(a);
        const sel = allCols.map((c) => (have.has(c) ? `${qa}.${quoteAnsi(c)} AS ${quoteAnsi(c)}` : `NULL AS ${quoteAnsi(c)}`)).join(", ");
        return `SELECT ${sel} FROM (${e.sql}) AS ${qa}`;
      });
      return { sql: aligned.join(" UNION ALL "), cols: allCols };
    }

    case "explode":
      return fail("E-CAPABILITY", "emitFelderaSql() does not support explode() (ARRAY JOIN); use UNNEST manually if needed.");
    case "unpivot":
      return fail("E-CAPABILITY", "emitFelderaSql() does not support unpivot().");
  }
}

function serializeConnectorSpec(spec: FelderaConnectorSpec, tableKey: string): string {
  if (typeof spec === "string") return quoteAnsiString(spec);
  if (Array.isArray(spec)) {
    const json = JSON.stringify(spec);
    if (json === undefined) fail("E-TYPE", `Invalid connector configuration for ${JSON.stringify(tableKey)}.`);
    return quoteAnsiString(json);
  }
  if (spec !== null && typeof spec === "object") {
    const json = JSON.stringify([spec]);
    if (json === undefined) fail("E-TYPE", `Invalid connector configuration for ${JSON.stringify(tableKey)}.`);
    return quoteAnsiString(json);
  }
  return fail("E-TYPE", `Invalid connector configuration for ${JSON.stringify(tableKey)}; expected JSON string, object, or array.`);
}

function findConnectorSpec(
  connectors: Readonly<Record<string, FelderaConnectorSpec>> | undefined,
  database: string,
  table: string,
  ddlName: string,
): FelderaConnectorSpec | undefined {
  if (!connectors) return undefined;
  const fq = `${database}.${table}`;
  if (Object.prototype.hasOwnProperty.call(connectors, fq)) return connectors[fq];
  if (Object.prototype.hasOwnProperty.call(connectors, table)) return connectors[table];
  if (Object.prototype.hasOwnProperty.call(connectors, ddlName)) return connectors[ddlName];
  return undefined;
}

// ---- Public API --------------------------------------------------------------------------------

/**
 * Emit a Feldera / DBSP ANSI/Calcite SQL program (`CREATE TABLE ... WITH (...)` DDL with inferred
 * `LATENESS` + `CREATE MATERIALIZED VIEW ... AS ...`) from a chdf `Frame` (`@chdf/chdf/seal`, ADR 0257).
 *
 * Pure and synchronous (L10): uses L8 ANSI double-quoted identifiers and single-quoted string literals.
 * Refuses unsupported ClickHouse-specific constructs (`rawSql`, `dictGet`, `windowFunnel`, opaque server calls,
 * query parameters, relative time) with `E-CAPABILITY`.
 */
export const emitFelderaSql: (frame: AnyFrame, options?: FelderaSqlOptions) => FelderaSqlProgram = /* @__PURE__ */ takes(
  "emitFelderaSql",
  "2 viewName lateness latenessColumn connectors catalog materialize",
  (rawFrame: AnyFrame, options?: FelderaSqlOptions): FelderaSqlProgram => {
    if (!isFrame(rawFrame)) fail("E-TYPE", "emitFelderaSql() requires a chdf Frame.");
    const frame = rawFrame as Fr;
    const plan: Plan = frame.toIR();
    const pHash = planHash(plan);
    const shortHash = pHash.slice(0, 8);
    const viewName = ident(options?.viewName ?? `chdf_mv_${shortHash}`);

    const warnings: string[] = [];
    const seenWarnings = new Set<string>();
    const warnOnce = (msg: string): void => {
      if (!seenWarnings.has(msg)) {
        seenWarnings.add(msg);
        warnings.push(msg);
      }
    };

    const { inferred: inferredLateness, warning: latenessWarn } = inferLateness(
      frame,
      options?.lateness,
      options?.latenessColumn,
    );
    if (latenessWarn) warnOnce(latenessWarn);

    const scans = collectScans(plan.root);
    if (scans.length === 0) {
      fail("E-CAPABILITY", "emitFelderaSql() requires at least one table scan source.");
    }

    const sources = buildSourcesMap(frame, scans, options?.catalog);

    // Bind plan to resolve concrete column lists and expression types where schemas are available.
    let boundFrames: WeakMap<object, readonly Col[]> = new WeakMap();
    let boundTypes: WeakMap<object, RType | null> = new WeakMap();
    if (scans.every((s) => sources.has(sourceKey(s.database, s.table)))) {
      try {
        const bound = bind(plan.root, sources, new Map());
        boundFrames = bound.seen.frames;
        boundTypes = bound.seen.types;
      } catch (err) {
        // Re-throw non-schema refusals or continue only if schema binding wasn't possible for DDL.
        if (err instanceof ChdfError && err.code === "E-CAPABILITY") throw err;
        warnOnce(`Plan binding skipped during Feldera SQL emission: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const scanRoles = collectScanRoles(plan.root);
    const explicitLatenessCol = options?.latenessColumn !== undefined ? ident(options.latenessColumn) : undefined;
    const anyScanMatchesExplicitCol =
      explicitLatenessCol !== undefined &&
      [...scanRoles.values()].some(
        (r) =>
          r.eventTime === explicitLatenessCol ||
          r.recordedAt?.column === explicitLatenessCol ||
          r.knownAt?.column === explicitLatenessCol,
      );

    // Collision-free DDL table disambiguation across databases/names.
    const bareCounts = new Map<string, number>();
    for (const s of scans) bareCounts.set(s.table, (bareCounts.get(s.table) ?? 0) + 1);
    const usedDdlNames = new Set<string>();
    const tableNamesByKey = new Map<string, string>();
    const tables: FelderaTableDdl[] = [];

    for (const scan of scans) {
      const k = sourceKey(scan.database, scan.table);
      const preferredName = (bareCounts.get(scan.table) ?? 0) > 1 ? `${scan.database}_${scan.table}` : scan.table;
      let ddlName = preferredName;
      if (usedDdlNames.has(ddlName)) {
        const qualified = `${scan.database}_${scan.table}`;
        if (!usedDdlNames.has(qualified)) {
          ddlName = qualified;
        } else {
          let suffix = 2;
          while (usedDdlNames.has(`${qualified}_${suffix}`)) suffix++;
          ddlName = `${qualified}_${suffix}`;
        }
      }
      usedDdlNames.add(ddlName);
      tableNamesByKey.set(k, ddlName);
      const cols = sources.get(k);
      if (!cols || cols.length === 0) {
        fail(
          "E-TYPE",
          `emitFelderaSql() requires known column types for ${scan.database}.${scan.table}; pass a typed tableRef or { catalog }.`,
        );
      }

      const myRoles = scanRoles.get(k);
      const myRoleCol = myRoles?.eventTime ?? myRoles?.recordedAt?.column ?? myRoles?.knownAt?.column;
      let scanLatenessCol: string | undefined;
      let scanLatenessInterval: string | undefined;
      if (explicitLatenessCol !== undefined) {
        if (!anyScanMatchesExplicitCol || myRoleCol === explicitLatenessCol) {
          scanLatenessCol = explicitLatenessCol;
          scanLatenessInterval = inferredLateness.intervalSql;
        }
      } else if (myRoleCol !== undefined) {
        scanLatenessCol = myRoleCol;
        if (options?.lateness !== undefined) {
          scanLatenessInterval = inferredLateness.intervalSql;
        } else if (myRoles?.lateness !== undefined && myRoles.eventTime !== undefined) {
          const parsed = nsToCeilSeconds(myRoles.lateness.ns, "roles.lateness");
          scanLatenessInterval = formatIntervalSql(parsed.seconds);
          if (parsed.rounded) {
            warnOnce(`Role lateness rounded up to whole seconds (${scanLatenessInterval}) for ANSI/Calcite DDL.`);
          }
        } else {
          scanLatenessInterval = formatIntervalSql(DEFAULT_CLOCK_LATENESS_SECONDS);
        }
      }

      let attachedCol: string | undefined;
      let attachedInterval: string | undefined;
      const colLines = cols.map((col) => {
        const ansiType = rtToAnsiDdlType(col.rt, warnings);
        const matchesLateness =
          scanLatenessCol !== undefined &&
          scanLatenessInterval !== undefined &&
          col.name === scanLatenessCol &&
          (col.rt.kind === "time" || col.rt.kind === "date" || col.rt.kind === "any");
        if (matchesLateness) {
          attachedCol = col.name;
          attachedInterval = scanLatenessInterval;
          return `  ${quoteAnsi(col.name)} ${ansiType} LATENESS ${scanLatenessInterval}`;
        }
        return `  ${quoteAnsi(col.name)} ${ansiType}`;
      });

      const connSpec = findConnectorSpec(options?.connectors, scan.database, scan.table, ddlName);
      const withClause = connSpec !== undefined
        ? ` WITH (\n  'connectors' = ${serializeConnectorSpec(connSpec, `${scan.database}.${scan.table}`)}\n)`
        : "";
      const ddl = `CREATE TABLE ${quoteAnsi(ddlName)} (\n${colLines.join(",\n")}\n)${withClause};`;

      tables.push({
        sourceKey: k,
        database: scan.database,
        table: scan.table,
        name: ddlName,
        ...(attachedCol !== undefined ? { latenessColumn: attachedCol } : {}),
        ...(attachedInterval !== undefined ? { latenessInterval: attachedInterval } : {}),
        ddl,
      });
    }

    let aliasSeq = 0;
    const ctx: EmitterCtx = {
      tableNamesByKey,
      warnings,
      warnOnce,
      boundFrames,
      boundTypes,
      nextAlias: (prefix) => `${prefix}${aliasSeq++}`,
    };

    const emitted = emitPlanNode(plan.root, ctx);
    const matClause = options?.materialize === true ? " WITH ('materialized' = 'true')" : "";
    const viewDdl = `CREATE MATERIALIZED VIEW ${quoteAnsi(viewName)}${matClause} AS\n${emitted.sql};`;
    const statements = [...tables.map((t) => t.ddl), viewDdl];
    const sql = `${statements.join("\n\n")}\n`;

    return deepFreeze({
      dialect: "feldera-calcite-ansi" as const,
      planHash: pHash,
      viewName,
      tables,
      viewDdl,
      statements,
      sql,
      inferredLateness,
      warnings,
    });
  },
);

/**
 * Analyze a chdf `Frame`'s IR plan and clock/event-time roles to deterministically select the optimal
 * incremental maintenance engine: ClickHouse incremental MV, ClickHouse refreshable MV, Feldera/DBSP,
 * or `"blocked"` when every engine is blocked (`@chdf/chdf/seal`, ADR 0257).
 *
 * Pure and synchronous (L10): never executes DDL or touches the network, clock, or filesystem.
 */
export const planIncrementalization: (
  frame: AnyFrame,
  options?: IncrementalizationOptions,
) => IncrementalizationPlan = /* @__PURE__ */ takes(
  "planIncrementalization",
  "2 prefer lateness latenessColumn database tableName viewName refresh partitionBy orderBy catalog onCluster populateAtomically connectors",
  (rawFrame: AnyFrame, options?: IncrementalizationOptions): IncrementalizationPlan => {
    if (!isFrame(rawFrame)) fail("E-TYPE", "planIncrementalization() requires a chdf Frame.");
    const frame = rawFrame as Fr;
    const prefer: IncrementalizationPreference = options?.prefer ?? "auto";
    if (!PREFERENCES.has(prefer)) {
      fail(
        "E-TYPE",
        `planIncrementalization({ prefer }) must be "auto", "clickhouse-incremental", "clickhouse-refreshable", or "feldera-dbsp", got ${JSON.stringify(prefer)}.`,
      );
    }

    const plan = frame.toIR();
    const pHash = planHash(plan);
    const inspection = inspectPlan(plan.root);
    const { inferred: inferredLateness } = inferLateness(frame, options?.lateness, options?.latenessColumn);

    const reasons: string[] = [];
    const blockers: IncrementalizationBlocker[] = [];

    const chCommonOpts = {
      ...(options?.database !== undefined ? { database: options.database } : {}),
      ...(options?.tableName !== undefined ? { tableName: options.tableName } : {}),
      ...(options?.viewName !== undefined ? { viewName: options.viewName } : {}),
      ...(options?.partitionBy !== undefined ? { partitionBy: options.partitionBy } : {}),
      ...(options?.orderBy !== undefined ? { orderBy: options.orderBy } : {}),
      ...(options?.catalog !== undefined ? { catalog: options.catalog } : {}),
      ...(options?.onCluster !== undefined ? { onCluster: options.onCluster } : {}),
      ...(options?.populateAtomically !== undefined ? { populateAtomically: options.populateAtomically } : {}),
    };

    const felderaOpts: FelderaSqlOptions = {
      ...(options?.viewName !== undefined ? { viewName: options.viewName } : {}),
      ...(options?.lateness !== undefined ? { lateness: options.lateness } : {}),
      ...(options?.latenessColumn !== undefined ? { latenessColumn: options.latenessColumn } : {}),
      ...(options?.connectors !== undefined ? { connectors: options.connectors } : {}),
      ...(options?.catalog !== undefined ? { catalog: options.catalog } : {}),
    };

    const tryChIncremental = (): MvSynthesisResult | undefined => {
      if (inspection.chIncIssues.length > 0) {
        blockers.push({
          engine: "clickhouse-incremental-mv",
          code: "E-CAPABILITY",
          reason: inspection.chIncIssues[0]!,
        });
        return undefined;
      }
      if (!inspection.hasAggregation) {
        blockers.push({
          engine: "clickhouse-incremental-mv",
          code: "E-CAPABILITY",
          reason: "Plan has no aggregation stage for AggregatingMergeTree incremental MV synthesis.",
        });
        return undefined;
      }
      try {
        return synthesizeMv(rawFrame, { mode: "incremental", ...chCommonOpts });
      } catch (err) {
        if (err instanceof ChdfError) {
          blockers.push({ engine: "clickhouse-incremental-mv", code: err.code, reason: err.message });
          return undefined;
        }
        throw err;
      }
    };

    const tryChRefreshable = (): MvSynthesisResult | undefined => {
      try {
        return synthesizeMv(rawFrame, {
          mode: "refreshable",
          refresh: options?.refresh ?? DEFAULT_REFRESH,
          ...chCommonOpts,
        });
      } catch (err) {
        if (err instanceof ChdfError) {
          blockers.push({ engine: "clickhouse-refreshable-mv", code: err.code, reason: err.message });
          return undefined;
        }
        throw err;
      }
    };

    const tryFeldera = (): FelderaSqlProgram | undefined => {
      try {
        return emitFelderaSql(rawFrame, felderaOpts);
      } catch (err) {
        if (err instanceof ChdfError) {
          blockers.push({ engine: "feldera-dbsp", code: err.code, reason: err.message });
          return undefined;
        }
        throw err;
      }
    };

    let route: IncrementalizationRoute = "blocked";
    let clickhouseMv: MvSynthesisResult | undefined;
    let felderaProgram: FelderaSqlProgram | undefined;

    if (prefer === "clickhouse-incremental") {
      clickhouseMv = tryChIncremental();
      if (clickhouseMv) {
        route = "clickhouse-incremental-mv";
        reasons.push("Explicitly preferred ClickHouse incremental MV and plan is compatible with AggregatingMergeTree.");
      } else {
        reasons.push("Preferred ClickHouse incremental MV is unavailable for this plan; attempting fallback.");
        felderaProgram = tryFeldera();
        if (felderaProgram && inspection.features.some((f) => DBSP_ADVANTAGED_FEATURES.has(f))) {
          route = "feldera-dbsp";
          reasons.push("Fell back to Feldera/DBSP for stateful incremental maintenance.");
        } else {
          clickhouseMv = tryChRefreshable();
          if (clickhouseMv) {
            felderaProgram = undefined;
            route = "clickhouse-refreshable-mv";
            reasons.push("Fell back to ClickHouse refreshable MV.");
          } else if (felderaProgram) {
            route = "feldera-dbsp";
            reasons.push("Fell back to Feldera/DBSP after ClickHouse refreshable MV was blocked.");
          } else {
            route = "blocked";
            reasons.push("All incrementalization engines are blocked for this plan.");
          }
        }
      }
    } else if (prefer === "clickhouse-refreshable") {
      clickhouseMv = tryChRefreshable();
      if (clickhouseMv) {
        route = "clickhouse-refreshable-mv";
        reasons.push("Explicitly preferred ClickHouse refreshable MV.");
      } else {
        route = "blocked";
        reasons.push("Preferred ClickHouse refreshable MV is blocked for this plan.");
      }
    } else if (prefer === "feldera-dbsp") {
      felderaProgram = tryFeldera();
      if (felderaProgram) {
        route = "feldera-dbsp";
        reasons.push("Explicitly preferred Feldera/DBSP and query translates cleanly to ANSI/Calcite SQL.");
      } else {
        reasons.push("Preferred Feldera/DBSP cannot emit this plan; falling back to ClickHouse.");
        clickhouseMv = tryChIncremental();
        if (clickhouseMv) {
          route = "clickhouse-incremental-mv";
          reasons.push("Fell back to ClickHouse incremental MV.");
        } else {
          clickhouseMv = tryChRefreshable();
          if (clickhouseMv) {
            route = "clickhouse-refreshable-mv";
            reasons.push("Fell back to ClickHouse refreshable MV.");
          } else {
            route = "blocked";
            reasons.push("All incrementalization engines are blocked for this plan.");
          }
        }
      }
    } else {
      // Auto routing: ClickHouse incremental MV for single-source compatible aggs ->
      // Feldera/DBSP for stateful features -> ClickHouse refreshable MV fallback -> blocked.
      const hasDbspAdvantage = inspection.features.some((f) => DBSP_ADVANTAGED_FEATURES.has(f));
      if (inspection.chIncIssues.length === 0 && inspection.hasAggregation) {
        clickhouseMv = tryChIncremental();
        if (clickhouseMv) {
          route = "clickhouse-incremental-mv";
          reasons.push("Single-source plan uses only ClickHouse AggregatingMergeTree-compatible operations.");
        }
      }
      if (!clickhouseMv && hasDbspAdvantage) {
        for (const issue of inspection.chIncIssues) {
          reasons.push(issue);
        }
        felderaProgram = tryFeldera();
        if (felderaProgram) {
          route = "feldera-dbsp";
          const matched = inspection.features.filter((f) => DBSP_ADVANTAGED_FEATURES.has(f));
          reasons.push(`Detected stateful feature(s) (${matched.join(", ")}); Feldera/DBSP maintains incremental deltas without full recompute.`);
        }
      }
      if (!clickhouseMv && !felderaProgram) {
        if (inspection.chIncIssues.length > 0 && !hasDbspAdvantage) {
          for (const issue of inspection.chIncIssues) reasons.push(issue);
        } else if (!inspection.hasAggregation) {
          reasons.push("Plan has no aggregation stage for AggregatingMergeTree incremental MV synthesis.");
        }
        clickhouseMv = tryChRefreshable();
        if (clickhouseMv) {
          route = "clickhouse-refreshable-mv";
          reasons.push("Routed to ClickHouse refreshable MV for bounded scheduled recomputation.");
        } else {
          route = "blocked";
          reasons.push("All incrementalization engines are blocked for this plan.");
        }
      }
    }

    if (inferredLateness.column !== undefined && inferredLateness.source === "role.lateness") {
      reasons.push(`Inferred lateness ${inferredLateness.intervalSql} on ${inferredLateness.column} from declared lateness role.`);
    } else if (inferredLateness.column !== undefined && inferredLateness.source === "override") {
      reasons.push(`Using explicit lateness override ${inferredLateness.intervalSql} on ${inferredLateness.column}.`);
    } else if (inferredLateness.column !== undefined) {
      reasons.push(`Inferred default lateness ${inferredLateness.intervalSql} on ${inferredLateness.column} from ${inferredLateness.source}.`);
    }

    const result: IncrementalizationPlan = {
      route,
      planHash: pHash,
      preferred: prefer,
      detectedFeatures: inspection.features,
      reasons,
      blockers,
      inferredLateness,
      ...(clickhouseMv !== undefined ? { clickhouseMvSql: clickhouseMv.ddl, clickhouseMv } : {}),
      ...(felderaProgram !== undefined ? { felderaSql: felderaProgram.sql, felderaProgram } : {}),
    };
    return deepFreeze(result);
  },
);
