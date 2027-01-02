// Offline AggregatingMergeTree & MATERIALIZED VIEW DDL synthesis, virtual data environments,
// and non-destructive deploy latency guard (spec §12.5, ADR 0143, 0248).
// Imported by `src/seal.ts` (`@chdf/chdf/seal`) and `src/ddl.ts` (`@chdf/chdf/ddl`) — never by `src/index.ts` or `src/sealed.ts`.
// Zero `node:*` imports, zero Arrow imports; synthesis functions are 100% L10-pure and never execute DDL at runtime.

import type {
  AnyFrame,
  BackfillPartitionSpec,
  BackfillStep,
  BackfillSynthesisOptions,
  BackfillSynthesisResult,
  BindValue,
  BoundParam,
  Catalog,
  ChDtype,
  ColumnInfo,
  Connection,
  ExecStatement,
  FixedDuration,
  InsertIntoTarget,
  MvRefreshOptions,
  MvSynthesisOptions,
  MvSynthesisResult,
  TableInfo,
  Transport,
} from "../spec/contracts.ts";
import { bind, compile } from "./bind.ts";
import { ident, typeText } from "./classify.ts";
import { connectionSnapshot, connectionTransport } from "./connect.ts";
import {
  civilDate,
  daysFromCivil,
  formatDecimal,
  formatDtype,
  geoWireDtype,
  instantWire,
  isDateValue,
  isDecimalValue,
  isInstantValue,
  isValidUtf8,
  parseDtype,
} from "./dtype.ts";
import { fail, nearest } from "./errors.ts";
import {
  WINDOW_FUNNEL_MODES,
  arithmeticType,
  bucketRt,
  magnitude,
  sumType,
  type Node,
} from "./expr.ts";
import { Fr, frameFromNode, isFrame, sourceFrame } from "./frame.ts";
import { randomQueryId } from "./http-wire.ts";
import { IR_VERSION, type Bucket, type Named, type PlanNode } from "./plan.ts";
import { decodeRowBinaryRaw } from "./rowbinary.ts";
import { COMPILER_VERSION, decimalExactMulSql, decimalQuotientSql, quote, sourceKey, userName, type Col, type Compiled } from "./sql.ts";
import { given, takes } from "./takes.ts";
import { FLOAT, UINT64, arrayOf, nullable, t, tzName, type RType } from "./types.ts";

const MV_SOURCE_SCHEMA = new WeakMap<MvSynthesisResult, ReadonlyMap<string, string>>();

const escapeSqlString = (s: string): string =>
  s.replace(/[\\\t\n\r\0\b\f']/g, (c) => ({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r", "\0": "\\0", "\b": "\\b", "\f": "\\f", "'": "\\'" })[c]!);

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const INT_CANON_RE = /^-?\d+$/;
const FLOAT_CANON_RE = /^(?:NaN|-?Infinity|-?inf|-?nan|-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)$/i;
const DEC_CANON_RE = /^-?\d+(?:\.\d+)?$/;

function unwrapMvDtype(d: ChDtype): ChDtype {
  let cur = d;
  while (cur.kind === "nullable" || cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") {
    cur = cur.inner;
  }
  return cur;
}

function isNullableMvDtype(d: ChDtype): boolean {
  let cur = d;
  while (cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") {
    cur = cur.inner;
  }
  return cur.kind === "nullable";
}

function bakedScalarSql(base: ChDtype, cleanType: string, value: unknown): string {
  if (typeof value !== "string") {
    fail("E-TYPE", `bakedLiteralSql() expected a canonical string literal for ${cleanType}, got ${typeof value}.`);
  }
  if (base.kind === "bool") {
    if (value !== "true" && value !== "false") {
      fail("E-TYPE", `bakedLiteralSql() invalid Bool literal ${JSON.stringify(value)} for ${cleanType}.`);
    }
    return `CAST(${value} AS ${cleanType})`;
  }
  if (base.kind === "datetime64") {
    if (!INT_CANON_RE.test(value)) {
      fail("E-TYPE", `bakedLiteralSql() invalid DateTime64 ticks ${JSON.stringify(value)} for ${cleanType}.`);
    }
    let formatted: string;
    try {
      formatted = instantWire(BigInt(value), base.precision);
    } catch (err) {
      return fail("E-TYPE", err instanceof Error ? err.message : String(err));
    }
    return `CAST('${escapeSqlString(formatted)}' AS ${cleanType})`;
  }
  if (base.kind === "datetime") {
    if (!INT_CANON_RE.test(value)) {
      fail("E-TYPE", `bakedLiteralSql() invalid DateTime ticks ${JSON.stringify(value)} for ${cleanType}.`);
    }
    let formatted: string;
    try {
      formatted = instantWire(BigInt(value), 0);
    } catch (err) {
      return fail("E-TYPE", err instanceof Error ? err.message : String(err));
    }
    return `CAST('${escapeSqlString(formatted)}' AS ${cleanType})`;
  }
  if (base.kind === "date") {
    if (!INT_CANON_RE.test(value)) {
      fail("E-TYPE", `bakedLiteralSql() invalid Date days ${JSON.stringify(value)} for ${cleanType}.`);
    }
    const days = BigInt(value);
    const cd = civilDate(days);
    if (daysFromCivil(cd.year, cd.month, cd.day) !== days) {
      fail("E-TYPE", `bakedLiteralSql() Date value ${JSON.stringify(value)} failed calendar round-trip.`);
    }
    return `CAST('${escapeSqlString(cd.text)}' AS ${cleanType})`;
  }
  if (base.kind === "int") {
    if (!INT_CANON_RE.test(value)) {
      fail("E-TYPE", `bakedLiteralSql() invalid integer literal ${JSON.stringify(value)} for ${cleanType}.`);
    }
    const n = BigInt(value);
    const bits = BigInt(base.bits);
    const min = base.signed ? -(1n << (bits - 1n)) : 0n;
    const max = base.signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
    if (n < min || n > max) {
      fail("E-TYPE", `bakedLiteralSql() integer ${value} is out of range for ${cleanType}.`);
    }
    return `CAST('${n.toString()}' AS ${cleanType})`;
  }
  if (base.kind === "float") {
    if (!FLOAT_CANON_RE.test(value)) {
      fail("E-TYPE", `bakedLiteralSql() invalid Float literal ${JSON.stringify(value)} for ${cleanType}.`);
    }
    return `CAST('${escapeSqlString(value)}' AS ${cleanType})`;
  }
  if (base.kind === "decimal") {
    if (!DEC_CANON_RE.test(value)) {
      fail("E-TYPE", `bakedLiteralSql() invalid Decimal literal ${JSON.stringify(value)} for ${cleanType}.`);
    }
    return `CAST('${escapeSqlString(value)}' AS ${cleanType})`;
  }
  return `CAST('${escapeSqlString(value)}' AS ${cleanType})`;
}

function bakedCompositeExpr(d: ChDtype, value: unknown): string {
  const cleanChildType = typeText(formatDtype(d));
  if (value === null) {
    if (!isNullableMvDtype(d)) {
      fail("E-TYPE", `bakedLiteralSql() cannot bind NULL to non-nullable ${cleanChildType}.`);
    }
    return `CAST(NULL AS ${cleanChildType})`;
  }
  const base = unwrapMvDtype(d);
  if (base.kind === "geo") {
    if (base.geo === "Geometry") {
      fail("E-TYPE", "bakedLiteralSql() does not support bare Geometry parameters; cast to a concrete geo type.");
    }
    return `CAST(${bakedCompositeExpr(geoWireDtype(base.geo), value)} AS ${cleanChildType})`;
  }
  if (base.kind === "array") {
    if (!Array.isArray(value)) {
      fail("E-TYPE", `bakedLiteralSql() expected an array value for ${cleanChildType}, got ${typeof value}.`);
    }
    return `[${value.map((el) => bakedCompositeExpr(base.item, el)).join(", ")}]`;
  }
  if (base.kind === "tuple") {
    if (!Array.isArray(value) || value.length !== base.elements.length) {
      fail(
        "E-TYPE",
        `bakedLiteralSql() expected a ${base.elements.length}-element tuple array for ${cleanChildType}.`,
      );
    }
    return `tuple(${base.elements.map((el, idx) => bakedCompositeExpr(el.dtype, value[idx])).join(", ")})`;
  }
  if (base.kind === "map") {
    if (!Array.isArray(value)) {
      fail("E-TYPE", `bakedLiteralSql() expected an array of [key, value] pairs for ${cleanChildType}.`);
    }
    const flatArgs: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const pair = value[i];
      if (!Array.isArray(pair) || pair.length !== 2 || pair[0] === null || pair[0] === undefined) {
        fail("E-TYPE", `bakedLiteralSql() Map entry[${i}] for ${cleanChildType} must be a [key, value] pair.`);
      }
      flatArgs.push(bakedCompositeExpr(base.key, pair[0]), bakedCompositeExpr(base.value, pair[1]));
    }
    return `map(${flatArgs.join(", ")})`;
  }
  return bakedScalarSql(base, cleanChildType, value);
}

/** Convert an author-baked canonical `BoundParam` into a strict ClickHouse typed SQL literal (L5, L8). */
export function bakedLiteralSql(type: string, value: BoundParam["value"]): string {
  const cleanType = typeText(type);
  if (value === null) return `CAST(NULL AS ${cleanType})`;
  const parsed = parseDtype(cleanType);
  const base = unwrapMvDtype(parsed);
  if (base.kind === "geo") {
    if (base.geo === "Geometry") {
      fail("E-TYPE", "bakedLiteralSql() does not support bare Geometry parameters; cast to a concrete geo type.");
    }
    return `CAST(${bakedCompositeExpr(geoWireDtype(base.geo), value)} AS ${cleanType})`;
  }
  if (base.kind === "array" || base.kind === "tuple" || base.kind === "map") {
    return `CAST(${bakedCompositeExpr(parsed, value)} AS ${cleanType})`;
  }
  return bakedScalarSql(base, cleanType, value);
}

/**
 * Single-pass, quote- and comment-aware ClickHouse `{name:Type}` placeholder replacer (L8, ADR 0262).
 * Skips single-quoted strings (`'...'`), backtick/double-quoted identifiers, `--` line comments,
 * and `/* ... *\/` block comments, and never rescans substituted literal values.
 */
export function inlineSqlSlots(sql: string, replacements: ReadonlyMap<string, string>): string {
  if (replacements.size === 0 || !sql.includes("{")) return sql;
  const n = sql.length;
  let out = "";
  let chunkStart = 0;
  let i = 0;

  while (i < n) {
    const ch = sql[i]!;
    if (ch === "'" || ch === "`" || ch === '"') {
      const q = ch;
      i++;
      while (i < n) {
        const c = sql[i]!;
        if (c === "\\" && i + 1 < n) {
          i += 2;
        } else if (c === q) {
          i++;
          if (i < n && sql[i] === q) {
            i++;
          } else {
            break;
          }
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === "-" && i + 1 < n && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && i + 1 < n && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && i + 1 < n && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && i + 1 < n && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === "{") {
      let j = i + 1;
      if (j < n && /[A-Za-z_]/.test(sql[j]!)) {
        j++;
        while (j < n && /[A-Za-z0-9_]/.test(sql[j]!)) j++;
        if (j < n && sql[j] === ":") {
          j++;
          let parenDepth = 0;
          let matchedEnd = -1;
          while (j < n) {
            const c = sql[j]!;
            if (c === "'") {
              j++;
              while (j < n) {
                if (sql[j] === "\\" && j + 1 < n) {
                  j += 2;
                } else if (sql[j] === "'") {
                  j++;
                  if (j < n && sql[j] === "'") j++;
                  else break;
                } else {
                  j++;
                }
              }
              continue;
            }
            if (c === "(") {
              parenDepth++;
              j++;
            } else if (c === ")") {
              if (parenDepth === 0) break;
              parenDepth--;
              j++;
            } else if (c === "}" && parenDepth === 0) {
              matchedEnd = j;
              break;
            } else if (c === "{" && parenDepth === 0) {
              break;
            } else {
              j++;
            }
          }
          if (matchedEnd > i) {
            const token = sql.slice(i, matchedEnd + 1);
            const rep = replacements.get(token);
            if (rep !== undefined) {
              out += sql.slice(chunkStart, i) + rep;
              chunkStart = matchedEnd + 1;
            }
            i = matchedEnd + 1;
            continue;
          }
        }
      }
    }
    i++;
  }

  return chunkStart === 0 ? sql : out + sql.slice(chunkStart);
}

/** Inline all author-baked literal parameters in a SQL string in a single safe pass (L8, ADR 0262). */
export function inlineSqlParams(
  sql: string,
  params: readonly { readonly name: string; readonly type: string; readonly value: BoundParam["value"] }[] | undefined,
): string {
  if (!params || params.length === 0) return sql;
  const replacements = new Map<string, string>();
  for (const p of params) {
    replacements.set(`{${p.name}:${p.type}}`, bakedLiteralSql(p.type, p.value));
  }
  return inlineSqlSlots(sql, replacements);
}

/** Inline all author-baked literal parameters in a compiled SQL query (L8). */
function inlineBakedParams(compiled: Compiled): string {
  return inlineSqlParams(compiled.sql, compiled.params);
}

const rtSqlType = (rt: RType): string => {
  const base = rt.text;
  if (!base) fail("E-TYPE", "synthesizeMv() requires fully resolved column types (got unknown type).");
  return typeText(rt.nullable ? `Nullable(${base})` : base);
};

const identitySql = (sql: string, rt: RType): string => {
  if (rt.kind !== "float") return sql;
  const key = `if(isNaN(${sql}), nan, ${sql} + 0)`;
  return rt.bits === 32 ? `toFloat32(${key})` : key;
};

const floatSql = (sql: string, rt: RType): { readonly sql: string; readonly rt: RType } =>
  rt.kind === "int" || rt.kind === "decimal"
    ? { sql: `toFloat64(${sql})`, rt: nullable(FLOAT, rt.nullable) }
    : { sql, rt };

const exactMeanSql = (sql: string, rt: RType): { readonly sql: string; readonly rt: RType } => {
  const bits = rt.kind === "int" ? (rt.bits ?? 64) : 0;
  if (bits < 32) return { sql, rt };
  if (bits === 256) return { sql: `toFloat64(${sql})`, rt: nullable(FLOAT, rt.nullable) };
  const wBits = bits === 128 ? 256 : 128;
  const prefix = rt.signed === false ? "UInt" : "Int";
  const widened = t[`${prefix}${wBits}` as "Int128"].rt;
  return { sql: `to${prefix}${wBits}(${sql})`, rt: nullable(widened, rt.nullable) };
};

const TZ_PARTITION_FNS = new Set([
  "toYYYYMM",
  "toYYYYMMDD",
  "toYear",
  "toMonth",
  "toDate",
  "toStartOfMonth",
  "toStartOfYear",
  "toStartOfDay",
  "toStartOfHour",
]);
const DATE_NO_TZ_PARTITION_FNS = new Set(["toStartOfWeek", "toStartOfMonth", "toStartOfYear"]);
const QUANTILE_P_RE = /^(?:0(?:\.\d+)?|1(?:\.0+)?|[1-9](?:\.\d+)?e-\d+)$/i;

/** Split top-level comma-separated partition arguments while verifying balanced parens, single quotes, and backticks (L8). */
function splitPartitionArgs(inside: string): string[] | undefined {
  const parts: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inBacktick = false;
  let from = 0;
  for (let i = 0; i < inside.length; i++) {
    const ch = inside[i]!;
    if (inSingle) {
      if (ch === "\\") return undefined;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inBacktick) {
      if (ch === "`") {
        if (inside[i + 1] === "`") i++;
        else inBacktick = false;
      }
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === "`") inBacktick = true;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth < 0) return undefined;
    } else if (ch === "," && depth === 0) {
      const seg = inside.slice(from, i).trim();
      if (!seg) return undefined;
      parts.push(seg);
      from = i + 1;
    }
  }
  if (depth !== 0 || inSingle || inBacktick) return undefined;
  const tail = inside.slice(from).trim();
  if (!tail) return undefined;
  parts.push(tail);
  return parts;
}

const UNSUPPORTED_PLAN_KINDS = new Set([
  "join",
  "asofJoin",
  "union",
  "explode",
  "unpivot",
  "distinct",
  "limitBy",
  "latestBy",
  "view",
  "inline",
  "rawQuery",
]);

const SUPPORTED_KERNELS = new Set([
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

const DISTINCT_MV_KERNELS = new Set(["count", "min", "max", "groupArray", "stringAgg"]);

/** Walk an arbitrary plan/expression AST iteratively (L13) and reject forbidden nodes in MV definitions. */
function validateNoForbiddenExprs(root: PlanNode): void {
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const kind = (cur as { kind?: unknown }).kind;
    if (kind === "param") {
      const name = String((cur as { name?: unknown }).name ?? "");
      fail(
        "E-CAPABILITY",
        `synthesizeMv() cannot synthesize a materialized view containing query parameter ${JSON.stringify(name)}: ClickHouse MATERIALIZED VIEW definitions forbid query parameters.`,
      );
    }
    if (kind === "relativeTime") {
      fail(
        "E-CAPABILITY",
        "synthesizeMv() cannot synthesize a materialized view containing relative time (ago()/now()/last()): materialized views evaluate at INSERT time.",
      );
    }
    if (kind === "window" || kind === "shift") {
      fail(
        "E-CAPABILITY",
        `synthesizeMv() does not support window or shift expressions (${kind}) in a materialized view.`,
      );
    }
    if (kind === "raw" || kind === "call" || kind === "aggCall") {
      fail(
        "E-CAPABILITY",
        `synthesizeMv() does not support raw SQL or opaque server call (${kind}) in a materialized view.`,
      );
    }
    if (kind === "subquery" || kind === "inSubquery") {
      fail(
        "E-CAPABILITY",
        `synthesizeMv() does not support ${kind === "inSubquery" ? "isIn(frame)" : "scalar subquery()"} expressions in a materialized view.`,
      );
    }
    if (kind === "agg") {
      const aggExpr = cur as Extract<Node, { kind: "agg" }>;
      if (!SUPPORTED_KERNELS.has(aggExpr.kernel)) {
        fail(
          "E-CAPABILITY",
          `synthesizeMv() does not support reduction ${aggExpr.kernel}() in an AggregatingMergeTree materialized view.`,
        );
      }
      if (aggExpr.distinct && !DISTINCT_MV_KERNELS.has(aggExpr.kernel)) {
        fail(
          "E-CAPABILITY",
          `synthesizeMv() does not support ${aggExpr.kernel}({ distinct: true }) in a materialized view.`,
        );
      }
    }
    for (const v of Array.isArray(cur) ? cur : Object.values(cur)) todo.push(v);
  }
}

interface ExtractedSpine {
  readonly scan: Extract<PlanNode, { kind: "scan" }>;
  readonly agg: Extract<PlanNode, { kind: "aggregate" }>;
  /** Post-aggregation nodes in bottom-to-top application order (closest to agg first). */
  readonly postNodes: readonly PlanNode[];
}

/** Extract the supported linear spine: scan -> [pre row ops] -> aggregate -> [post ops]. */
function extractSpine(root: PlanNode): ExtractedSpine {
  const postTopDown: PlanNode[] = [];
  let agg: Extract<PlanNode, { kind: "aggregate" }> | null = null;
  let scan: Extract<PlanNode, { kind: "scan" }> | null = null;

  let cur: PlanNode | undefined = root;
  while (cur) {
    if (UNSUPPORTED_PLAN_KINDS.has(cur.kind)) {
      fail("E-CAPABILITY", `synthesizeMv() does not support ${cur.kind} in a materialized view definition.`);
    }
    if (cur.kind === "scan") {
      if (cur.final) {
        fail("E-CAPABILITY", "synthesizeMv() does not support final() scans in a materialized view definition.");
      }
      if (cur.sample) {
        fail("E-CAPABILITY", "synthesizeMv() does not support sample() scans in a materialized view definition.");
      }
      scan = cur;
      break;
    }
    if (cur.kind === "aggregate") {
      if (agg !== null) {
        fail("E-CAPABILITY", "synthesizeMv() supports a single aggregation stage, not nested aggregations.");
      }
      if (cur.modifier !== undefined) {
        fail("E-CAPABILITY", `synthesizeMv() does not support ${cur.modifier === "rollup" ? "withRollup()" : "withCube()"} in a materialized view definition.`);
      }
      if (cur.bucket && cur.bucket.fill.policy !== "none") {
        fail(
          "E-CAPABILITY",
          `synthesizeMv() does not support resample({ fill: ${JSON.stringify(cur.bucket.fill.policy)} }); only fill: "none" is supported in a materialized view.`,
        );
      }
      agg = cur;
      cur = cur.source;
      continue;
    }
    if (agg === null) {
      postTopDown.push(cur);
    } else {
      if (cur.kind === "limit" || cur.kind === "sort") {
        fail("E-CAPABILITY", `synthesizeMv() does not support ${cur.kind}() before aggregation in a materialized view.`);
      }
    }
    cur = "source" in cur ? cur.source : undefined;
  }

  if (!scan) fail("E-CAPABILITY", "synthesizeMv() requires a table scan source.");
  if (!agg) fail("E-CAPABILITY", "synthesizeMv() requires an aggregation (groupBy().agg(), agg(), or resample({ fill: 'none' }).agg()).");

  return { scan, agg, postNodes: postTopDown.reverse() };
}

interface StateSlot {
  readonly colName: string;
  readonly stateType: string;
  readonly outputType: string;
  readonly stateSql: string;
}

interface LeafSynthesis {
  readonly slots: readonly StateSlot[];
  /**
   * Either a direct SQL merge expression (producing `outRt` directly in the base rollup SELECT),
   * OR a post-merge Node (e.g., `decimalDiv`) computed over two base-rollup helper columns!
   */
  readonly baseCols: readonly { readonly name: string; readonly mergeSql: string; readonly rt: RType }[];
  readonly postNode: Node;
  readonly outRt: RType;
}

/** Rewrite an aggregate measure expression, replacing every leaf `agg` node with a column ref produced by `onLeaf`. */
function rewriteMeasureExpr(
  root: Node,
  onLeaf: (leaf: Extract<Node, { kind: "agg" }>) => Node,
): { readonly rewritten: Node; readonly isDirectLeaf: boolean; readonly leafCount: number } {
  if (root.kind === "agg") {
    return { rewritten: onLeaf(root), isDirectLeaf: true, leafCount: 1 };
  }
  let leafCount = 0;
  const walk = (node: Node): Node => {
    if (node.kind === "agg") {
      leafCount++;
      return onLeaf(node);
    }
    switch (node.kind) {
      case "unary": return Object.freeze({ ...node, arg: walk(node.arg) });
      case "cast": return Object.freeze({ ...node, arg: walk(node.arg) });
      case "as": return Object.freeze({ ...node, arg: walk(node.arg) });
      case "bin": return Object.freeze({ ...node, lhs: walk(node.lhs), rhs: walk(node.rhs) });
      case "decimalDiv": return Object.freeze({ ...node, num: walk(node.num), den: walk(node.den) });
      case "in": return Object.freeze({ ...node, arg: walk(node.arg), values: Object.freeze(node.values.map(walk)) });
      case "case":
        return Object.freeze({
          ...node,
          branches: Object.freeze(node.branches.map(([w, th]) => Object.freeze([walk(w), walk(th)] as const))),
          otherwise: node.otherwise ? walk(node.otherwise) : null,
        });
      case "at": return Object.freeze({ ...node, base: walk(node.base), key: walk(node.key) });
      case "dictGet":
        return Object.freeze({
          ...node,
          keys: Object.freeze(node.keys.map(walk)),
          ...(node.default ? { default: walk(node.default) } : {}),
        });
      case "builtin":
      case "geo":
        return Object.freeze({ ...node, args: Object.freeze(node.args.map(walk)) });
      case "lambda": return Object.freeze({ ...node, body: walk(node.body) });
      default: return node;
    }
  };
  return { rewritten: walk(root), isDirectLeaf: false, leafCount };
}

/** Rebuild a post-agg plan node chain on top of a new base PlanNode (skipping annotate/expect already verified on the original plan). */
function reattachPostNodes(base: PlanNode, postNodes: readonly PlanNode[]): PlanNode {
  let cur = base;
  for (const node of postNodes) {
    if (node.kind === "annotate" || node.kind === "expect") continue;
    cur = Object.freeze({ ...node, source: cur } as PlanNode);
  }
  return cur;
}

/** Extract the exact ClickHouse bucket expression from chdf's own `#resample` lowering for `fill: "none"`. */
function compileBucketExpr(bucket: Bucket, onName: string, onColRt: RType): string {
  const nonNullOnRt = nullable(onColRt, false);
  const probeScan: PlanNode = Object.freeze({ kind: "scan", database: "_mv_probe", table: "_mv_s", final: false });
  const probeAgg: PlanNode = Object.freeze({
    kind: "aggregate",
    source: probeScan,
    keys: Object.freeze([]),
    bucket: Object.freeze({
      ...bucket,
      on: Object.freeze({ kind: "col", name: onName }),
    }),
    measures: Object.freeze([
      Object.freeze([
        "_mv_c",
        Object.freeze({ kind: "agg", kernel: "count", args: Object.freeze([]), options: Object.freeze({}), where: null, distinct: false }),
      ] as const),
    ]),
    dropNullKeys: false,
  });
  const sources = new Map<string, readonly Col[]>([
    [sourceKey("_mv_probe", "_mv_s"), [Object.freeze({ name: onName, rt: nonNullOnRt })]],
  ]);
  const compiled = compile(probeAgg, sources, new Map(), undefined, { rewrites: false });
  const sql = inlineBakedParams(compiled);
  const targetAlias = ` AS ${quote(onName)}, count()`;
  const idx = sql.indexOf(targetAlias);
  if (!sql.startsWith("SELECT ") || idx < 0) {
    fail("E-INTERNAL", `Could not extract resample bucket expression from compiled SQL: ${sql}`);
  }
  const rawExpr = sql.slice("SELECT ".length, idx);
  return rawExpr.replace(/(?:`_chdf_0`|\b_chdf_0)\./g, "`_mv_s`.");
}

function resolveCatalogScanCols(cat: Catalog<any, any> | undefined, database: string, table: string): readonly Col[] | undefined {
  if (!cat) return undefined;
  try {
    const tbl = (cat as unknown as { table(db: string, name: string): unknown }).table(database, table);
    if (isFrame(tbl)) return tbl.cols;
  } catch {
    // Table not in provided catalog; caller handles missing schema cleanly.
  }
  return undefined;
}

/**
 * Synthesize offline ClickHouse `AggregatingMergeTree` (incremental) or `MergeTree` (`REFRESH EVERY/AFTER`)
 * + `MATERIALIZED VIEW` DDL and read SQL from a chdf `Frame` (spec §12.5, decisions 0143, 0238).
 *
 * Pure and synchronous (L10): emits administrator-applied DDL text only and never runs DDL at runtime.
 */
export const synthesizeMv: (frame: AnyFrame, options?: MvSynthesisOptions) => MvSynthesisResult = /* @__PURE__ */ takes(
  "synthesizeMv",
  "2 mode refresh database tableName viewName partitionBy orderBy catalog onCluster populateAtomically",
  (rawFrame: AnyFrame, options?: MvSynthesisOptions): MvSynthesisResult => {
    if (!isFrame(rawFrame)) fail("E-TYPE", "synthesizeMv() requires a chdf Frame.");
    if (options?.populateAtomically !== undefined && typeof options.populateAtomically !== "boolean") {
      fail("E-TYPE", "synthesizeMv({ populateAtomically }) must be a boolean.");
    }
    const mode = options?.mode ?? "incremental";
    if (mode !== "incremental" && mode !== "refreshable") {
      fail("E-TYPE", `synthesizeMv({ mode }) must be "incremental" or "refreshable", not ${JSON.stringify(mode)}.`);
    }
    if (mode === "refreshable") {
      return synthesizeRefreshableMv(rawFrame as Fr, options ?? {});
    }
    if (options?.refresh !== undefined) {
      fail("E-TYPE", 'synthesizeMv({ refresh }) is only valid when mode is "refreshable".');
    }
    const frame = rawFrame as Fr;

    const plan = frame.toIR();
    const { scan, agg, postNodes } = extractSpine(plan.root);
    validateNoForbiddenExprs(plan.root);

    // Resolve source table schema (preferring frame's own scan schema, falling back to options.catalog).
    const scanFrame = frameFromNode(scan, frame);
    const scanCols = scanFrame.cols.length > 0
      ? scanFrame.cols
      : resolveCatalogScanCols(options?.catalog, scan.database, scan.table) ?? [];
    if (scanCols.length === 0) {
      fail(
        "E-TYPE",
        `synthesizeMv() requires known column types for ${scan.database}.${scan.table}; pass a typed tableRef or { catalog }.`,
      );
    }

    // Validate the original frame compiles cleanly and obtain canonical planHash.
    const origCompiled = frame.sql();
    const pHash = origCompiled.planHash;
    const shortHash = pHash.slice(0, 8);

    // Validate and quote target names (L8).
    const targetDb = options?.database !== undefined ? ident(options.database) : ident(scan.database);
    const targetTable = options?.tableName !== undefined ? ident(options.tableName) : ident(`${scan.table}_mv_${shortHash}_target`);
    const targetView = options?.viewName !== undefined ? ident(options.viewName) : ident(`${scan.table}_mv_${shortHash}`);
    const clusterName = options?.onCluster !== undefined ? ident(options.onCluster) : undefined;

    // Bind full plan against resolved scan schema to obtain exact RTypes for every expression and stage.
    const sources = new Map<string, readonly Col[]>([[sourceKey(scan.database, scan.table), scanCols]]);
    const bound = bind(plan.root, sources, new Map());
    const aggInputCols = bound.seen.frames.get(agg.source) ?? [];
    const aggInputByName = new Map<string, Col>(aggInputCols.map((c) => [c.name, c]));

    const typeOf = (node: Node): RType => {
      const rt = bound.seen.types.get(node) ?? (node.kind === "col" ? aggInputByName.get(node.name)?.rt : undefined);
      if (!rt || rt.kind === "any" || !rt.text) {
        fail("E-TYPE", "synthesizeMv() requires concrete column and expression types (unknown type encountered).");
      }
      return rt;
    };

    // ---- 1. Collect group keys & pre-aggregate projection inputs ----
    const preExprs: Named[] = [];
    const preFilters: Node[] = [];
    let preSeq = 0;
    const addPreExpr = (prefix: string, expr: Node): string => {
      const alias = `_mv_${prefix}${preSeq++}`;
      preExprs.push(Object.freeze([alias, expr] as const));
      return alias;
    };

    interface KeyInfo {
      readonly name: string;
      readonly rt: RType;
      readonly typeText: string;
      readonly mvSelectExpr: string;
    }
    const keyInfos: KeyInfo[] = [];
    const keyNamesSet = new Set<string>();

    if (agg.bucket) {
      if (agg.bucket.on.kind !== "col") {
        fail("E-CAPABILITY", "synthesizeMv() requires resample({ on }) to be a column.");
      }
      const onName = agg.bucket.on.name;
      const onCol = aggInputByName.get(onName);
      if (!onCol) fail("E-NAME", `Unknown resample time column ${JSON.stringify(onName)}.`);
      const outRt = bucketRt(onCol.rt, agg.bucket.every, agg.bucket.tz, false);
      if (onCol.rt.nullable) {
        preFilters.push(Object.freeze({ kind: "unary", op: "NOT", arg: Object.freeze({ kind: "unary", op: "IS_NULL", arg: agg.bucket.on }) }));
      }
      const preBucketAlias = addPreExpr("b", agg.bucket.on);
      const rawBucketExpr = compileBucketExpr(agg.bucket, preBucketAlias, onCol.rt);
      const bucketExpr = onCol.rt.nullable
        ? rawBucketExpr.replace(new RegExp(escapeRegex(`\`_mv_s\`.${quote(preBucketAlias)}`), "g"), `assumeNotNull(\`_mv_s\`.${quote(preBucketAlias)})`)
        : rawBucketExpr;
      keyInfos.push({
        name: onName,
        rt: outRt,
        typeText: rtSqlType(outRt),
        mvSelectExpr: bucketExpr,
      });
      keyNamesSet.add(onName);
    }

    for (const [keyName, keyExpr] of agg.keys) {
      const rawRt = typeOf(keyExpr);
      const outRt = agg.dropNullKeys ? nullable(rawRt, false) : rawRt;
      if (agg.dropNullKeys && rawRt.nullable) {
        preFilters.push(Object.freeze({ kind: "unary", op: "NOT", arg: Object.freeze({ kind: "unary", op: "IS_NULL", arg: keyExpr }) }));
      }
      const preKeyAlias = addPreExpr("k", keyExpr);
      const rawRef = `\`_mv_s\`.${quote(preKeyAlias)}`;
      const nonNullRef = agg.dropNullKeys && rawRt.nullable ? `assumeNotNull(${rawRef})` : rawRef;
      const mvKeyExpr = identitySql(nonNullRef, outRt);
      keyInfos.push({
        name: keyName,
        rt: outRt,
        typeText: rtSqlType(outRt),
        mvSelectExpr: mvKeyExpr,
      });
      keyNamesSet.add(keyName);
    }

    // ---- 2. Validate orderBy and partitionBy options against group keys ----
    const keyInfoByName = new Map<string, KeyInfo>(keyInfos.map((k) => [k.name, k]));
    let orderByCols: string[];
    if (options?.orderBy !== undefined) {
      if (!Array.isArray(options.orderBy) || !options.orderBy.every((k) => typeof k === "string")) {
        fail("E-TYPE", "synthesizeMv() orderBy must be an array of group key column names.");
      }
      const seenOrd = new Set<string>();
      for (const k of options.orderBy) {
        if (!keyNamesSet.has(k)) {
          fail("E-TYPE", `synthesizeMv() orderBy column ${JSON.stringify(k)} is not a group key (available keys: ${keyInfos.map((x) => x.name).join(", ") || "none"}).`);
        }
        if (seenOrd.has(k)) {
          fail("E-TYPE", `synthesizeMv() orderBy contains duplicate key ${JSON.stringify(k)}.`);
        }
        seenOrd.add(k);
      }
      const missingKeys = keyInfos.map((k) => k.name).filter((name) => !seenOrd.has(name));
      if (missingKeys.length > 0) {
        const allKeys = keyInfos.map((k) => k.name);
        fail(
          "E-IR",
          `synthesizeMv() orderBy must include all group keys for AggregatingMergeTree (missing: ${missingKeys.map((k) => JSON.stringify(k)).join(", ")}; group keys: ${allKeys.join(", ")}).`,
          { suggestion: `Include every group key in orderBy (e.g. orderBy: ${JSON.stringify(allKeys)}), optionally reordered for your query prefix.` },
        );
      }
      orderByCols = [...options.orderBy];
    } else {
      orderByCols = keyInfos.map((k) => k.name);
    }
    const orderBySet = new Set(orderByCols);
    const hasNullableOrderKey = orderByCols.some((name) => keyInfoByName.get(name)?.rt.nullable === true);

    let partitionBySql: string | undefined;
    const partitionColNames = new Set<string>();
    if (options?.partitionBy !== undefined) {
      const availKeys = keyInfos.map((x) => x.name).join(", ") || "none";
      const parseKeyRef = (raw: string): string | undefined => {
        const s = raw.trim();
        if (keyNamesSet.has(s)) return s;
        if (s.length >= 2 && s.startsWith("`") && s.endsWith("`")) {
          const inner = s.slice(1, -1);
          // Reject unescaped backticks inside backtick-quoted identifier.
          let unescaped = "";
          for (let i = 0; i < inner.length; i++) {
            const ch = inner[i]!;
            if (ch === "`") {
              if (inner[i + 1] !== "`") return undefined;
              unescaped += "`";
              i++;
            } else {
              unescaped += ch;
            }
          }
          if (keyNamesSet.has(unescaped)) return unescaped;
        }
        return undefined;
      };
      const parseTzArg = (raw: string, context: string): string => {
        const s = raw.trim();
        const m = /^'([^'\\]+)'$/.exec(s);
        if (!m) {
          fail("E-TYPE", `synthesizeMv() partitionBy ${JSON.stringify(context)} timezone argument must be a single-quoted IANA time-zone name.`);
        }
        return tzName(m[1]!);
      };
      const requireTemporalPartitionKey = (fn: string, col: string, hasTz: boolean, context: string): void => {
        const info = keyInfoByName.get(col)!;
        const kind = info.rt.kind;
        if (fn === "toStartOfHour") {
          if (kind !== "time") {
            fail(
              "E-TYPE",
              `synthesizeMv() partitionBy ${JSON.stringify(context)} requires a DateTime or DateTime64 group key, but ${JSON.stringify(col)} has type ${info.typeText}.`,
              { suggestion: `Use a DateTime or DateTime64 group key with ${fn}(), or use toYYYYMM(${col}) / toDate(${col}) for Date columns.` },
            );
          }
          return;
        }
        if (kind !== "date" && kind !== "time") {
          fail(
            "E-TYPE",
            `synthesizeMv() partitionBy ${JSON.stringify(context)} requires a temporal group key (Date, Date32, DateTime, or DateTime64), but ${JSON.stringify(col)} has type ${info.typeText}.`,
            { suggestion: `Partition directly by ${JSON.stringify(col)} or apply ${fn}() to a Date/DateTime group key.` },
          );
        }
        if (hasTz && kind === "date" && DATE_NO_TZ_PARTITION_FNS.has(fn)) {
          fail(
            "E-TYPE",
            `synthesizeMv() partitionBy ${JSON.stringify(context)} does not allow a timezone argument on ${info.typeText} group key ${JSON.stringify(col)} (ClickHouse allows timezone on ${fn}() only for DateTime/DateTime64).`,
            { suggestion: `Omit the timezone argument (e.g. ${fn === "toStartOfWeek" ? `toStartOfWeek(${col}, 1)` : `${fn}(${col})`}) or partition on a DateTime/DateTime64 column.` },
          );
        }
      };
      const parsePartitionItem = (raw: string): { readonly sql: string; readonly col: string } => {
        const s = raw.trim();
        if (!s) {
          fail("E-TYPE", "synthesizeMv() partitionBy element must be a non-empty group key or time-partitioning expression.");
        }
        const directCol = parseKeyRef(s);
        if (directCol !== undefined) {
          return { sql: quote(directCol), col: directCol };
        }
        const fnMatch = /^([A-Za-z_][A-Za-z0-9_]*)\((.*)\)$/.exec(s);
        const fn = fnMatch?.[1];
        const args = fnMatch ? splitPartitionArgs(fnMatch[2]!) : undefined;
        if (!fn || !args) {
          fail(
            "E-TYPE",
            `synthesizeMv() partitionBy ${JSON.stringify(s)} must be a group key name or a valid time-partitioning function over a group key (available keys: ${availKeys}).`,
          );
        }
        if (fn === "toStartOfWeek") {
          const col = parseKeyRef(args[0]!);
          if (!col) {
            fail("E-TYPE", `synthesizeMv() partitionBy ${JSON.stringify(s)} references unknown group key ${JSON.stringify(args[0]!)} (available keys: ${availKeys}).`);
          }
          if (args.length === 1) {
            requireTemporalPartitionKey(fn, col, false, s);
            return { sql: `toStartOfWeek(${quote(col)})`, col };
          }
          if (args.length === 2 || args.length === 3) {
            if (!/^[0-9]$/.test(args[1]!)) {
              fail(
                "E-TYPE",
                `synthesizeMv() partitionBy ${JSON.stringify(s)} has invalid week mode ${JSON.stringify(args[1]!)}: expected integer 0-9.`,
                { suggestion: `Write toStartOfWeek(${col}, 1, 'UTC') to supply both a week mode (0-9) and a timezone.` },
              );
            }
            const mode = args[1]!;
            if (args.length === 2) {
              requireTemporalPartitionKey(fn, col, false, s);
              return { sql: `toStartOfWeek(${quote(col)}, ${mode})`, col };
            }
            const tz = parseTzArg(args[2]!, s);
            requireTemporalPartitionKey(fn, col, true, s);
            return { sql: `toStartOfWeek(${quote(col)}, ${mode}, '${tz}')`, col };
          }
          fail("E-TYPE", `synthesizeMv() partitionBy ${JSON.stringify(s)} takes 1 to 3 arguments: toStartOfWeek(col[, mode[, 'tz']]).`);
        }
        if (TZ_PARTITION_FNS.has(fn) && (args.length === 1 || args.length === 2)) {
          const col = parseKeyRef(args[0]!);
          if (!col) {
            fail("E-TYPE", `synthesizeMv() partitionBy ${JSON.stringify(s)} references unknown group key ${JSON.stringify(args[0]!)} (available keys: ${availKeys}).`);
          }
          if (args.length === 1) {
            requireTemporalPartitionKey(fn, col, false, s);
            return { sql: `${fn}(${quote(col)})`, col };
          }
          const tz = parseTzArg(args[1]!, s);
          requireTemporalPartitionKey(fn, col, true, s);
          return { sql: `${fn}(${quote(col)}, '${tz}')`, col };
        }
        return fail(
          "E-TYPE",
          `synthesizeMv() partitionBy ${JSON.stringify(s)} must be a group key name or a valid time-partitioning function over a group key (available keys: ${availKeys}).`,
        );
      };

      const rawPartOpt = options.partitionBy;
      if (Array.isArray(rawPartOpt)) {
        if (rawPartOpt.length === 0 || !rawPartOpt.every((el) => typeof el === "string" && el.trim().length > 0)) {
          fail("E-TYPE", "synthesizeMv() partitionBy array must contain one or more non-empty partition expression strings.");
        }
        const parsed = rawPartOpt.map((el) => parsePartitionItem(el));
        for (const p of parsed) partitionColNames.add(p.col);
        partitionBySql = parsed.length === 1 ? parsed[0]!.sql : `tuple(${parsed.map((p) => p.sql).join(", ")})`;
      } else if (typeof rawPartOpt === "string") {
        const s = rawPartOpt.trim();
        if (!s) {
          fail("E-TYPE", "synthesizeMv() partitionBy must be a non-empty string or string array referencing group keys.");
        }
        const directCol = parseKeyRef(s);
        if (directCol !== undefined) {
          partitionBySql = quote(directCol);
          partitionColNames.add(directCol);
        } else {
          const tupleMatch = /^(?:tuple\s*)?\((.*)\)$/.exec(s);
          if (tupleMatch) {
            const parts = splitPartitionArgs(tupleMatch[1]!);
            if (!parts || parts.length === 0) {
              fail("E-TYPE", `synthesizeMv() partitionBy ${JSON.stringify(s)} is not a valid tuple partition expression.`);
            }
            const parsed = parts.map((el) => parsePartitionItem(el));
            for (const p of parsed) partitionColNames.add(p.col);
            partitionBySql = parsed.length === 1 ? parsed[0]!.sql : `tuple(${parsed.map((p) => p.sql).join(", ")})`;
          } else {
            const parsed = parsePartitionItem(s);
            partitionBySql = parsed.sql;
            partitionColNames.add(parsed.col);
          }
        }
      } else {
        fail("E-TYPE", "synthesizeMv() partitionBy must be a non-empty string or string array referencing group keys.");
      }
    }

    // ---- 3. Decompose every measure and leaf reduction into state slots & merge expressions ----
    const usedStateColNames = new Set<string>(keyInfos.map((k) => k.name));
    const allocStateCol = (hint: string): string => {
      const clean = hint.startsWith("_chdf_") ? `mv_${hint.slice(6)}` : hint;
      let candidate = clean;
      let n = 1;
      while (usedStateColNames.has(candidate)) {
        candidate = `${clean}_${n++}`;
      }
      usedStateColNames.add(candidate);
      return candidate;
    };

    const allStateSlots: StateSlot[] = [];
    const baseMergeCols: { readonly name: string; readonly mergeSql: string; readonly rt: RType }[] = [];
    const usedBaseNames = new Set<string>(keyInfos.map((k) => k.name));
    const allocBaseCol = (hint: string): string => {
      let candidate = hint;
      let n = 1;
      while (usedBaseNames.has(candidate)) {
        candidate = `${hint}_${n++}`;
      }
      usedBaseNames.add(candidate);
      return candidate;
    };

    const synthesizeLeaf = (
      leaf: Extract<Node, { kind: "agg" }>,
      namePrefix: string,
      preferredDirectCol: string | undefined,
    ): LeafSynthesis => {
      if (!SUPPORTED_KERNELS.has(leaf.kernel)) {
        fail(
          "E-CAPABILITY",
          `synthesizeMv() does not support reduction ${leaf.kernel}() in an AggregatingMergeTree materialized view.`,
        );
      }
      if (leaf.distinct && !DISTINCT_MV_KERNELS.has(leaf.kernel)) {
        fail(
          "E-CAPABILITY",
          `synthesizeMv() does not support ${leaf.kernel}({ distinct: true }) in a materialized view.`,
        );
      }

      const whereAlias = leaf.where ? addPreExpr("w", leaf.where) : undefined;
      const condU8 = whereAlias ? `toUInt8(ifNull(\`_mv_s\`.${quote(whereAlias)}, 0))` : undefined;

      // 0-arg count() / count().where(cond)
      if (leaf.kernel === "count" && leaf.args.length === 0) {
        const colName = allocStateCol(`${namePrefix}_state`);
        const slot: StateSlot = condU8
          ? {
              colName,
              stateType: "AggregateFunction(countIf, UInt8)",
              outputType: "UInt64",
              stateSql: `countIfState(${condU8})`,
            }
          : {
              colName,
              stateType: "AggregateFunction(count)",
              outputType: "UInt64",
              stateSql: "countState()",
            };
        const mergeSql = condU8 ? `countIfMerge(\`_mv_t\`.${quote(colName)})` : `countMerge(\`_mv_t\`.${quote(colName)})`;
        const baseName = preferredDirectCol ?? allocBaseCol(`_mv_m_${namePrefix}`);
        usedBaseNames.add(baseName);
        return {
          slots: [slot],
          baseCols: [{ name: baseName, mergeSql, rt: UINT64 }],
          postNode: Object.freeze({ kind: "col", name: baseName }),
          outRt: UINT64,
        };
      }

      const rawArgRts = leaf.args.map((a) => typeOf(a));
      const argAliases = leaf.args.map((a) => addPreExpr("a", a));
      const argSqls = argAliases.map((alias) =>
        condU8 ? `if(${condU8}, \`_mv_s\`.${quote(alias)}, NULL)` : `\`_mv_s\`.${quote(alias)}`,
      );
      const effRts = rawArgRts.map((rt) => nullable(rt, condU8 !== undefined || rt.nullable));
      const arg0 = argSqls[0]!;
      const rt0 = rawArgRts[0]!;
      const eff0 = effRts[0]!;
      const eff0Type = rtSqlType(eff0);

      const singleResult = (slot: StateSlot, mergeSql: string, outRt: RType): LeafSynthesis => {
        const baseName = preferredDirectCol ?? allocBaseCol(`_mv_m_${namePrefix}`);
        usedBaseNames.add(baseName);
        return {
          slots: [slot],
          baseCols: [{ name: baseName, mergeSql, rt: outRt }],
          postNode: Object.freeze({ kind: "col", name: baseName }),
          outRt,
        };
      };

      const makeUniq = (approx: boolean): LeafSynthesis => {
        const uniqFn = approx ? "uniq" : "uniqExact";
        const keyed = identitySql(arg0, eff0);
        const colName = allocStateCol(`${namePrefix}_state`);
        if (eff0.nullable) {
          return singleResult(
            {
              colName,
              stateType: `AggregateFunction(${uniqFn}If, ${eff0Type}, UInt8)`,
              outputType: "UInt64",
              stateSql: `${uniqFn}IfState(${keyed}, isNotNull(${keyed}))`,
            },
            `${uniqFn}IfMerge(\`_mv_t\`.${quote(colName)})`,
            UINT64,
          );
        }
        return singleResult(
          {
            colName,
            stateType: `AggregateFunction(${uniqFn}, ${eff0Type})`,
            outputType: "UInt64",
            stateSql: `${uniqFn}State(${keyed})`,
          },
          `${uniqFn}Merge(\`_mv_t\`.${quote(colName)})`,
          UINT64,
        );
      };

      switch (leaf.kernel) {
        case "count": {
          if (leaf.distinct) return makeUniq(false);
          const colName = allocStateCol(`${namePrefix}_state`);
          return singleResult(
            {
              colName,
              stateType: `AggregateFunction(count, ${eff0Type})`,
              outputType: "UInt64",
              stateSql: `countState(${arg0})`,
            },
            `countMerge(\`_mv_t\`.${quote(colName)})`,
            UINT64,
          );
        }
        case "nunique":
          return makeUniq(leaf.options.approx === true);

        case "sum": {
          const outSumRt = sumType(rt0);
          const digits = eff0.kind === "decimal" ? (eff0.bits ?? 38) : 0;
          const scale = eff0.scale ?? 0;
          const widenDec = digits > 18 && digits <= 38;
          const sumArg = widenDec ? `toDecimal256(${arg0}, ${scale})` : arg0;
          const sumArgType = widenDec
            ? typeText(eff0.nullable ? `Nullable(Decimal(76, ${scale}))` : `Decimal(76, ${scale})`)
            : eff0Type;
          const wrapMerge = (m: string): string => (widenDec ? `toDecimal128(${m}, ${scale})` : m);

          if (leaf.options.minCount === undefined) {
            const colName = allocStateCol(`${namePrefix}_state`);
            return singleResult(
              {
                colName,
                stateType: `AggregateFunction(sum, ${sumArgType})`,
                outputType: rtSqlType(outSumRt),
                stateSql: `sumState(${sumArg})`,
              },
              `ifNull(${wrapMerge(`sumMerge(\`_mv_t\`.${quote(colName)})`)}, 0)`,
              outSumRt,
            );
          }

          const nullableOut = nullable(outSumRt, true);
          if (leaf.options.minCount === 1) {
            const colName = allocStateCol(`${namePrefix}_state`);
            return singleResult(
              {
                colName,
                stateType: `AggregateFunction(sumOrNull, ${sumArgType})`,
                outputType: rtSqlType(nullableOut),
                stateSql: `sumOrNullState(${sumArg})`,
              },
              wrapMerge(`sumOrNullMerge(\`_mv_t\`.${quote(colName)})`),
              nullableOut,
            );
          }

          const sumCol = allocStateCol(`${namePrefix}_sum_state`);
          const cntCol = allocStateCol(`${namePrefix}_count_state`);
          const baseName = preferredDirectCol ?? allocBaseCol(`_mv_m_${namePrefix}`);
          usedBaseNames.add(baseName);
          return {
            slots: [
              {
                colName: sumCol,
                stateType: `AggregateFunction(sum, ${sumArgType})`,
                outputType: rtSqlType(outSumRt),
                stateSql: `sumState(${sumArg})`,
              },
              {
                colName: cntCol,
                stateType: `AggregateFunction(count, ${eff0Type})`,
                outputType: "UInt64",
                stateSql: `countState(${arg0})`,
              },
            ],
            baseCols: [
              {
                name: baseName,
                mergeSql: `if(countMerge(\`_mv_t\`.${quote(cntCol)}) >= ${leaf.options.minCount}, ifNull(${wrapMerge(`sumMerge(\`_mv_t\`.${quote(sumCol)})`)}, 0), NULL)`,
                rt: nullableOut,
              },
            ],
            postNode: Object.freeze({ kind: "col", name: baseName }),
            outRt: nullableOut,
          };
        }

        case "min":
        case "max": {
          const fn = leaf.kernel === "min" ? "minOrNull" : "maxOrNull";
          const outRt = nullable(rt0, true);
          const colName = allocStateCol(`${namePrefix}_state`);
          return singleResult(
            {
              colName,
              stateType: `AggregateFunction(${fn}, ${eff0Type})`,
              outputType: rtSqlType(outRt),
              stateSql: `${fn}State(${arg0})`,
            },
            `${fn}Merge(\`_mv_t\`.${quote(colName)})`,
            outRt,
          );
        }

        case "mean": {
          if (eff0.kind !== "decimal") {
            const { sql: mArg, rt: mRt } = exactMeanSql(arg0, eff0);
            const outRt = nullable(FLOAT, true);
            const colName = allocStateCol(`${namePrefix}_state`);
            return singleResult(
              {
                colName,
                stateType: `AggregateFunction(avgOrNull, ${rtSqlType(mRt)})`,
                outputType: "Nullable(Float64)",
                stateSql: `avgOrNullState(${mArg})`,
              },
              `avgOrNullMerge(\`_mv_t\`.${quote(colName)})`,
              outRt,
            );
          }

          // Exact decimal mean (S13): sum state + count state -> post-merge decimalDiv!
          const decSumRt = sumType(rt0);
          const scale = decSumRt.scale ?? 0;
          const bits = magnitude(eff0);
          const widen256 = bits > 64 && bits <= 127;
          const sumInputSql = widen256 ? `toDecimal256(${arg0}, ${scale})` : arg0;
          const sumInputType = widen256
            ? typeText(eff0.nullable ? `Nullable(Decimal(76, ${scale}))` : `Decimal(76, ${scale})`)
            : eff0Type;
          const sumMergeRt = nullable(t.Decimal(bits > 64 ? 76 : 38, scale).rt, true);
          const sumCol = allocStateCol(`${namePrefix}_sum_state`);
          const cntCol = allocStateCol(`${namePrefix}_count_state`);
          const numBase = allocBaseCol(`_mv_num_${namePrefix}`);
          const denBase = allocBaseCol(`_mv_den_${namePrefix}`);
          const outRt = nullable(decSumRt, true);
          return {
            slots: [
              {
                colName: sumCol,
                stateType: `AggregateFunction(sum, ${sumInputType})`,
                outputType: rtSqlType(sumMergeRt),
                stateSql: `sumState(${sumInputSql})`,
              },
              {
                colName: cntCol,
                stateType: `AggregateFunction(count, ${eff0Type})`,
                outputType: "UInt64",
                stateSql: `countState(${arg0})`,
              },
            ],
            baseCols: [
              { name: numBase, mergeSql: `sumMerge(\`_mv_t\`.${quote(sumCol)})`, rt: sumMergeRt },
              { name: denBase, mergeSql: `countMerge(\`_mv_t\`.${quote(cntCol)})`, rt: UINT64 },
            ],
            postNode: Object.freeze({
              kind: "decimalDiv",
              num: Object.freeze({ kind: "col", name: numBase }),
              den: Object.freeze({ kind: "col", name: denBase }),
              scale,
              rounding: "half_away_from_zero",
            }),
            outRt,
          };
        }

        case "wavg": {
          const arg1 = argSqls[1]!;
          const rt1 = rawArgRts[1]!;
          const eff1 = effRts[1]!;
          if (eff0.kind !== "decimal") {
            const xF = floatSql(arg0, eff0);
            const wF = floatSql(arg1, eff1);
            const outRt = nullable(FLOAT, true);
            const colName = allocStateCol(`${namePrefix}_state`);
            return singleResult(
              {
                colName,
                stateType: `AggregateFunction(avgWeightedOrNull, ${rtSqlType(xF.rt)}, ${rtSqlType(wF.rt)})`,
                outputType: "Nullable(Float64)",
                stateSql: `avgWeightedOrNullState(${xF.sql}, ${wF.sql})`,
              },
              `avgWeightedOrNullMerge(\`_mv_t\`.${quote(colName)})`,
              outRt,
            );
          }

          // Exact decimal weighted average (S13): exact sum(x*w) / sum(w where both non-null).
          const prodRt = nullable(arithmeticType("MUL", rt0, rt1), false);
          const prodEff = nullable(prodRt, condU8 !== undefined || rt0.nullable || rt1.nullable);
          const prodSql = decimalExactMulSql(arg0, eff0, arg1, eff1, prodRt);
          const prodBits = magnitude(prodEff);
          const prodScale = prodEff.scale ?? 0;
          const prodWiden256 = prodBits > 64 && prodBits <= 127;
          const prodSumArg = prodWiden256 ? `toDecimal256(${prodSql}, ${prodScale})` : prodSql;
          const prodSumType = prodWiden256
            ? typeText(prodEff.nullable ? `Nullable(Decimal(76, ${prodScale}))` : `Decimal(76, ${prodScale})`)
            : rtSqlType(prodEff);
          const prodOutRt = nullable(t.Decimal(prodBits > 64 ? 76 : 38, prodScale).rt, true);

          // Denominator: always cast weight into non-nullable Decimal(38, wScale) or Decimal(76, wScale)
          // matching sql.ts total(weight, w.rt), substituting 0 whenever filtered out or either side is NULL
          // so stateType and sumState(...) match identically on ClickHouse (H-11).
          const rawX = `\`_mv_s\`.${quote(argAliases[0]!)}`;
          const rawW = `\`_mv_s\`.${quote(argAliases[1]!)}`;
          const skipConds: string[] = [];
          if (condU8) skipConds.push(`NOT (${condU8})`);
          if (rt0.nullable) skipConds.push(`isNull(${rawX})`);
          if (rt1.nullable) skipConds.push(`isNull(${rawW})`);
          const wScale = rt1.scale ?? 0;
          const wMag = magnitude(rt1);
          const wSumWide = wMag > 64;
          const wTargetBits = wSumWide ? 256 : 128;
          const wDecDigits = wSumWide ? 76 : 38;
          const nonNullW = rt1.nullable ? `assumeNotNull(${rawW})` : rawW;
          const wZero = rt1.kind === "decimal"
            ? `toDecimal${wMag + 1}(0, ${wScale})`
            : `CAST(0 AS ${typeText(nullable(rt1, false).text)})`;
          const wBase = skipConds.length ? `if(${skipConds.join(" OR ")}, ${wZero}, ${nonNullW})` : nonNullW;
          const wDecArg = `toDecimal${wTargetBits}(${wBase}, ${wScale})`;
          const wDecType = typeText(`Decimal(${wDecDigits}, ${wScale})`);
          const wOutRt = nullable(t.Decimal(wDecDigits, wScale).rt, true);

          const outBits: 128 | 256 = Math.max(magnitude(rt0), wMag) > 128 ? 256 : 128;
          const outScale = rt0.scale ?? 0;
          const outRt = nullable(t.Decimal(outBits === 256 ? 76 : 38, outScale).rt, true);
          const numCol = allocStateCol(`${namePrefix}_num_state`);
          const denCol = allocStateCol(`${namePrefix}_den_state`);
          const baseName = preferredDirectCol ?? allocBaseCol(`_mv_m_${namePrefix}`);
          usedBaseNames.add(baseName);
          const mergeSql = decimalQuotientSql(
            `sumMerge(\`_mv_t\`.${quote(numCol)})`,
            prodOutRt,
            `sumMerge(\`_mv_t\`.${quote(denCol)})`,
            wOutRt,
            outScale,
            outBits,
          );
          return {
            slots: [
              { colName: numCol, stateType: `AggregateFunction(sum, ${prodSumType})`, outputType: rtSqlType(prodOutRt), stateSql: `sumState(${prodSumArg})` },
              { colName: denCol, stateType: `AggregateFunction(sum, ${wDecType})`, outputType: wDecType, stateSql: `sumState(${wDecArg})` },
            ],
            baseCols: [
              { name: baseName, mergeSql, rt: outRt },
            ],
            postNode: Object.freeze({ kind: "col", name: baseName }),
            outRt,
          };
        }

        case "quantile": {
          const p = leaf.options.p ?? "0.5";
          if (!QUANTILE_P_RE.test(p)) fail("E-TYPE", `Invalid quantile parameter p: ${JSON.stringify(p)}.`);
          const qfn = leaf.options.approx ? "quantileOrNull" : "quantileExactInclusiveOrNull";
          const wideInt = eff0.kind === "int" && (eff0.bits ?? 0) >= 128;
          const isDec = eff0.kind === "decimal";
          const qArg = wideInt || isDec ? `toFloat64(${arg0})` : arg0;
          const qRt = wideInt || isDec ? nullable(FLOAT, eff0.nullable) : eff0;
          const outRt = nullable(FLOAT, true);
          const colName = allocStateCol(`${namePrefix}_state`);
          return singleResult(
            {
              colName,
              stateType: `AggregateFunction(${qfn}(${p}), ${rtSqlType(qRt)})`,
              outputType: "Nullable(Float64)",
              stateSql: `${qfn}State(${p})(${qArg})`,
            },
            `${qfn}Merge(${p})(\`_mv_t\`.${quote(colName)})`,
            outRt,
          );
        }

        case "quantiles": {
          const ps = leaf.options.ps ?? ["0.5"];
          if (ps.length === 0 || !ps.every((p) => QUANTILE_P_RE.test(p) && Number(p) >= 0 && Number(p) <= 1)) {
            fail("E-TYPE", `Invalid quantiles levels: ${JSON.stringify(ps)}.`);
          }
          const pArgs = ps.join(", ");
          const qfn = leaf.options.approx ? "quantiles" : "quantilesExactInclusive";
          const wideInt = eff0.kind === "int" && (eff0.bits ?? 0) >= 128;
          const isDec = eff0.kind === "decimal";
          const qArg = wideInt || isDec ? `toFloat64(${arg0})` : arg0;
          const qRt = wideInt || isDec ? nullable(FLOAT, eff0.nullable) : eff0;
          const outRt = arrayOf(FLOAT);
          const qCol = allocStateCol(`${namePrefix}_state`);
          const cntCol = allocStateCol(`${namePrefix}_count_state`);
          const baseName = preferredDirectCol ?? allocBaseCol(`_mv_m_${namePrefix}`);
          usedBaseNames.add(baseName);
          return {
            slots: [
              {
                colName: qCol,
                stateType: `AggregateFunction(${qfn}(${pArgs}), ${rtSqlType(qRt)})`,
                outputType: "Array(Float64)",
                stateSql: `${qfn}State(${pArgs})(${qArg})`,
              },
              {
                colName: cntCol,
                stateType: `AggregateFunction(count, ${eff0Type})`,
                outputType: "UInt64",
                stateSql: `countState(${arg0})`,
              },
            ],
            baseCols: [
              {
                name: baseName,
                mergeSql: `if(countMerge(\`_mv_t\`.${quote(cntCol)}) = 0, CAST([] AS Array(Float64)), ${qfn}Merge(${pArgs})(\`_mv_t\`.${quote(qCol)}))`,
                rt: outRt,
              },
            ],
            postNode: Object.freeze({ kind: "col", name: baseName }),
            outRt,
          };
        }

        case "topK": {
          const k = leaf.options.n ?? 1;
          if (!Number.isSafeInteger(k) || k < 1) fail("E-TYPE", `Invalid topK() parameter k: ${String(k)}.`);
          const lf = leaf.options.loadFactor;
          if (lf !== undefined && (!Number.isSafeInteger(lf) || lf < 1)) {
            fail("E-TYPE", `Invalid topK() parameter loadFactor: ${String(lf)}.`);
          }
          const valRawSql = `\`_mv_s\`.${quote(argAliases[0]!)}`;
          const valSql = rt0.kind === "bool" ? `CAST(${valRawSql} AS ${rtSqlType(rt0)})` : valRawSql;
          const keyedSql = identitySql(valSql, rt0);
          const valType = rtSqlType(rt0);
          const tkParams = lf !== undefined ? `${k}, ${lf}` : `${k}`;
          const chFn = `topK${condU8 ? "If" : ""}`;
          const outRt = arrayOf(nullable(rt0, false));
          const colName = allocStateCol(`${namePrefix}_state`);
          return singleResult(
            {
              colName,
              stateType: condU8
                ? `AggregateFunction(${chFn}(${tkParams}), ${valType}, UInt8)`
                : `AggregateFunction(${chFn}(${tkParams}), ${valType})`,
              outputType: rtSqlType(outRt),
              stateSql: condU8
                ? `${chFn}State(${tkParams})(${keyedSql}, ${condU8})`
                : `${chFn}State(${tkParams})(${keyedSql})`,
            },
            `${chFn}Merge(${tkParams})(\`_mv_t\`.${quote(colName)})`,
            outRt,
          );
        }

        case "groupArray":
        case "groupUniqArray": {
          const uniq = leaf.kernel === "groupUniqArray" || leaf.distinct;
          const valRawSql = `\`_mv_s\`.${quote(argAliases[0]!)}`;
          const valSql = rt0.kind === "bool" ? `CAST(${valRawSql} AS ${rtSqlType(rt0)})` : valRawSql;
          const argSql = uniq ? identitySql(valSql, rt0) : valSql;
          const valType = rtSqlType(rt0);
          const chFn = `${uniq ? "groupUniqArray" : "groupArray"}${condU8 ? "If" : ""}`;
          const outRt = arrayOf(nullable(rt0, false));
          const colName = allocStateCol(`${namePrefix}_state`);
          return singleResult(
            {
              colName,
              stateType: condU8
                ? `AggregateFunction(${chFn}, ${valType}, UInt8)`
                : `AggregateFunction(${chFn}, ${valType})`,
              outputType: rtSqlType(outRt),
              stateSql: condU8
                ? `${chFn}State(${argSql}, ${condU8})`
                : `${chFn}State(${argSql})`,
            },
            `${chFn}Merge(\`_mv_t\`.${quote(colName)})`,
            outRt,
          );
        }

        case "stringAgg": {
          const sep = leaf.options.sep ?? "";
          if (typeof sep !== "string") fail("E-TYPE", "stringAgg() separator must be a string.");
          const valRawSql = `\`_mv_s\`.${quote(argAliases[0]!)}`;
          const argSql = leaf.distinct ? identitySql(valRawSql, rt0) : valRawSql;
          const valType = rtSqlType(rt0);
          const chFn = `${leaf.distinct ? "groupUniqArray" : "groupArray"}${condU8 ? "If" : ""}`;
          const outRt = nullable(t.String.rt, true);
          const colName = allocStateCol(`${namePrefix}_state`);
          const mergeCall = `${chFn}Merge(\`_mv_t\`.${quote(colName)})`;
          const sepLit = bakedLiteralSql("String", sep);
          return singleResult(
            {
              colName,
              stateType: condU8
                ? `AggregateFunction(${chFn}, ${valType}, UInt8)`
                : `AggregateFunction(${chFn}, ${valType})`,
              outputType: "Nullable(String)",
              stateSql: condU8
                ? `${chFn}State(${argSql}, ${condU8})`
                : `${chFn}State(${argSql})`,
            },
            `if(empty(${mergeCall}), CAST(NULL AS Nullable(String)), arrayStringConcat(${mergeCall}, ${sepLit}))`,
            outRt,
          );
        }

        case "any":
        case "anyLast": {
          const valRawSql = `\`_mv_s\`.${quote(argAliases[0]!)}`;
          const valSql = rt0.kind === "bool" ? `CAST(${valRawSql} AS ${rtSqlType(rt0)})` : valRawSql;
          const valType = rtSqlType(rt0);
          const outRt = rt0.kind === "array" || rt0.kind === "map" ? rt0 : nullable(rt0, true);
          const fn = `${leaf.kernel}OrNull${condU8 ? "If" : ""}`;
          const colName = allocStateCol(`${namePrefix}_state`);
          return singleResult(
            {
              colName,
              stateType: condU8
                ? `AggregateFunction(${fn}, ${valType}, UInt8)`
                : `AggregateFunction(${fn}, ${valType})`,
              outputType: rtSqlType(outRt),
              stateSql: condU8
                ? `${fn}State(${valSql}, ${condU8})`
                : `${fn}State(${valSql})`,
            },
            `${fn}Merge(\`_mv_t\`.${quote(colName)})`,
            outRt,
          );
        }

        case "windowFunnel": {
          const tsRt = rawArgRts[0]!;
          const winOpt = leaf.options.window;
          if (winOpt === undefined) fail("E-TYPE", "windowFunnel() is missing its window parameter.");
          const tsRawSql = `\`_mv_s\`.${quote(argAliases[0]!)}`;
          const tsNonNullSql = tsRt.nullable ? `assumeNotNull(${tsRawSql})` : tsRawSql;
          let tsExpr: string;
          let tsStateType: string;
          let wTicks: bigint;
          if (tsRt.kind === "time") {
            const wNs = BigInt((winOpt as FixedDuration).ns);
            if (tsRt.text.startsWith("DateTime64")) {
              const tickNs = 10n ** BigInt(9 - (tsRt.precision ?? 0));
              wTicks = wNs / tickNs;
              tsExpr = `bitXor(reinterpretAsUInt64(reinterpretAsInt64(${tsNonNullSql})), toUInt64(9223372036854775808))`;
              tsStateType = "UInt64";
            } else {
              wTicks = wNs / 1_000_000_000n;
              tsExpr = tsNonNullSql;
              tsStateType = typeText(nullable(tsRt, false).text);
            }
          } else if (tsRt.kind === "date") {
            wTicks = BigInt((winOpt as FixedDuration).ns) / 86_400_000_000_000n;
            tsExpr = tsRt.text === "Date32"
              ? `bitXor(reinterpretAsUInt64(toInt64(toInt32(${tsNonNullSql}))), toUInt64(9223372036854775808))`
              : `toUInt64(toUInt16(${tsNonNullSql}))`;
            tsStateType = "UInt64";
          } else if (tsRt.kind === "int") {
            if ((tsRt.bits ?? 64) > 64) {
              fail("E-CAPABILITY", `synthesizeMv() does not support windowFunnel() on ${tsRt.text} timestamps (ClickHouse supports up to 64-bit integers).`);
            }
            wTicks = BigInt(winOpt as number);
            if (tsRt.signed === false) {
              tsExpr = tsNonNullSql;
              tsStateType = typeText(nullable(tsRt, false).text);
            } else {
              tsExpr = `bitXor(reinterpretAsUInt64(toInt64(${tsNonNullSql})), toUInt64(9223372036854775808))`;
              tsStateType = "UInt64";
            }
          } else {
            return fail("E-CAPABILITY", `synthesizeMv() does not support windowFunnel() on ${tsRt.text || tsRt.kind} timestamps.`);
          }
          if (wTicks < 0n) fail("E-TYPE", `Invalid windowFunnel() window duration: ${wTicks.toString()}.`);
          const mode = leaf.options.mode;
          if (mode !== undefined && !(WINDOW_FUNNEL_MODES as readonly string[]).includes(mode)) {
            fail("E-TYPE", `Invalid windowFunnel() mode: ${JSON.stringify(mode)}.`);
          }
          const condArgs: string[] = [];
          for (let i = 1; i < argAliases.length; i++) {
            const cRaw = `\`_mv_s\`.${quote(argAliases[i]!)}`;
            condArgs.push(rawArgRts[i]!.nullable ? `toUInt8(ifNull(${cRaw}, 0))` : `toUInt8(${cRaw})`);
          }
          const tsGuard = tsRt.nullable ? `isNotNull(${tsRawSql})` : undefined;
          const wfCond = condU8 && tsGuard ? `toUInt8((${condU8}) AND ${tsGuard})` : (condU8 ?? tsGuard);
          const wfParams = mode !== undefined ? `${wTicks.toString()}, '${mode}'` : wTicks.toString();
          const chFn = wfCond ? "windowFunnelIf" : "windowFunnel";
          const stateTypes = [tsStateType, ...condArgs.map(() => "UInt8"), ...(wfCond ? ["UInt8"] : [])];
          const stateExprs = [tsExpr, ...condArgs, ...(wfCond ? [wfCond] : [])];
          const colName = allocStateCol(`${namePrefix}_state`);
          return singleResult(
            {
              colName,
              stateType: `AggregateFunction(${chFn}(${wfParams}), ${stateTypes.join(", ")})`,
              outputType: "UInt8",
              stateSql: `${chFn}State(${wfParams})(${stateExprs.join(", ")})`,
            },
            `ifNull(${chFn}Merge(${wfParams})(\`_mv_t\`.${quote(colName)}), toUInt8(0))`,
            t.UInt8.rt,
          );
        }

        case "var":
        case "std": {
          const ddof = leaf.options.ddof ?? 1;
          const kernel = `${leaf.kernel === "var" ? "var" : "stddev"}${ddof === 0 ? "Pop" : "Samp"}Stable`;
          const statCol = allocStateCol(`${namePrefix}_state`);
          const cntCol = allocStateCol(`${namePrefix}_count_state`);
          const slots: StateSlot[] = [
            { colName: statCol, stateType: `AggregateFunction(${kernel}, ${eff0Type})`, outputType: "Nullable(Float64)", stateSql: `${kernel}State(${arg0})` },
            { colName: cntCol, stateType: `AggregateFunction(count, ${eff0Type})`, outputType: "UInt64", stateSql: `countState(${arg0})` },
          ];
          let nanTerm = "";
          if (ddof === 0 && eff0.kind === "float") {
            const nanCol = allocStateCol(`${namePrefix}_nan_state`);
            const nanType = rtSqlType(nullable(FLOAT, eff0.nullable));
            slots.push({
              colName: nanCol,
              stateType: `AggregateFunction(any, ${nanType})`,
              outputType: nanType,
              stateSql: `anyState(toFloat64(${arg0}) * 0)`,
            });
            nanTerm = ` + anyMerge(\`_mv_t\`.${quote(nanCol)})`;
          }
          const outRt = nullable(FLOAT, true);
          const baseName = preferredDirectCol ?? allocBaseCol(`_mv_m_${namePrefix}`);
          usedBaseNames.add(baseName);
          return {
            slots,
            baseCols: [
              {
                name: baseName,
                mergeSql: `if(countMerge(\`_mv_t\`.${quote(cntCol)}) >= ${ddof + 1}, ${kernel}Merge(\`_mv_t\`.${quote(statCol)})${nanTerm}, NULL)`,
                rt: outRt,
              },
            ],
            postNode: Object.freeze({ kind: "col", name: baseName }),
            outRt,
          };
        }

        case "cov":
        case "corr": {
          const arg1 = argSqls[1]!;
          const eff1 = effRts[1]!;
          const eff1Type = rtSqlType(eff1);
          const ddof = leaf.kernel === "corr" ? 1 : (leaf.options.ddof ?? 1);
          const kernel = leaf.kernel === "corr" ? "corrStable" : (ddof === 0 ? "covarPopStable" : "covarSampStable");
          const statCol = allocStateCol(`${namePrefix}_state`);
          const cntCol = allocStateCol(`${namePrefix}_count_state`);
          let cntSlot: StateSlot;
          let cntMerge: string;
          if (eff0.nullable && eff1.nullable) {
            cntSlot = {
              colName: cntCol,
              stateType: "AggregateFunction(countIf, UInt8)",
              outputType: "UInt64",
              stateSql: `countIfState(isNotNull(${arg0}) AND isNotNull(${arg1}))`,
            };
            cntMerge = `countIfMerge(\`_mv_t\`.${quote(cntCol)})`;
          } else if (eff0.nullable) {
            cntSlot = { colName: cntCol, stateType: `AggregateFunction(count, ${eff0Type})`, outputType: "UInt64", stateSql: `countState(${arg0})` };
            cntMerge = `countMerge(\`_mv_t\`.${quote(cntCol)})`;
          } else if (eff1.nullable) {
            cntSlot = { colName: cntCol, stateType: `AggregateFunction(count, ${eff1Type})`, outputType: "UInt64", stateSql: `countState(${arg1})` };
            cntMerge = `countMerge(\`_mv_t\`.${quote(cntCol)})`;
          } else {
            cntSlot = { colName: cntCol, stateType: "AggregateFunction(count)", outputType: "UInt64", stateSql: "countState()" };
            cntMerge = `countMerge(\`_mv_t\`.${quote(cntCol)})`;
          }
          const slots: StateSlot[] = [
            {
              colName: statCol,
              stateType: `AggregateFunction(${kernel}, ${eff0Type}, ${eff1Type})`,
              outputType: "Nullable(Float64)",
              stateSql: `${kernel}State(${arg0}, ${arg1})`,
            },
            cntSlot,
          ];
          let nanTerm = "";
          if (leaf.kernel === "cov" && ddof === 0 && (eff0.kind === "float" || eff1.kind === "float")) {
            const nanCol = allocStateCol(`${namePrefix}_nan_state`);
            const nanType = rtSqlType(nullable(FLOAT, eff0.nullable || eff1.nullable));
            slots.push({
              colName: nanCol,
              stateType: `AggregateFunction(any, ${nanType})`,
              outputType: nanType,
              stateSql: `anyState(toFloat64(${arg0}) * 0 + toFloat64(${arg1}) * 0)`,
            });
            nanTerm = ` + anyMerge(\`_mv_t\`.${quote(nanCol)})`;
          }
          const outRt = nullable(FLOAT, true);
          const baseName = preferredDirectCol ?? allocBaseCol(`_mv_m_${namePrefix}`);
          usedBaseNames.add(baseName);
          return {
            slots,
            baseCols: [
              {
                name: baseName,
                mergeSql: `if(${cntMerge} >= ${ddof + 1}, ${kernel}Merge(\`_mv_t\`.${quote(statCol)})${nanTerm}, NULL)`,
                rt: outRt,
              },
            ],
            postNode: Object.freeze({ kind: "col", name: baseName }),
            outRt,
          };
        }

        case "argMax":
        case "argMin": {
          const valRawSql = `\`_mv_s\`.${quote(argAliases[0]!)}`;
          const valSql = rt0.kind === "bool" ? `CAST(${valRawSql} AS ${rtSqlType(rt0)})` : valRawSql;
          const valType = rtSqlType(rt0);
          const outRt = rt0.kind === "array" || rt0.kind === "map" ? rt0 : nullable(rt0, true);
          const colName = allocStateCol(`${namePrefix}_state`);
          const ord = leaf.options.orderBy;
          if (ord?.length) {
            const maximize = (leaf.kernel === "argMax") === (ord[0]!.dir === "asc");
            const parts: string[] = [];
            const types: string[] = [];
            for (const key of ord) {
              const kRt = typeOf(key.expr);
              const kAlias = addPreExpr("o", key.expr);
              const kRaw = `\`_mv_s\`.${quote(kAlias)}`;
              const kSql = kRt.kind === "bool" ? `CAST(${kRaw} AS ${rtSqlType(kRt)})` : kRaw;
              if (kRt.nullable) {
                const useIsNull = maximize === (key.nulls === "first");
                parts.push(`${useIsNull ? "isNull" : "isNotNull"}(${kSql})`);
                types.push("UInt8");
              }
              if (kRt.kind === "float") {
                const g = maximize ? `NOT isNaN(${kSql})` : `isNaN(${kSql})`;
                parts.push(kRt.nullable ? `ifNull(${g}, ${maximize ? 0 : 1})` : g);
                types.push("UInt8");
              }
              if (key.dir === ord[0]!.dir) {
                parts.push(kSql);
                types.push(rtSqlType(kRt));
              } else {
                const n = kRt.nullable;
                const wrapN = (base: string): string => (n ? `Nullable(${base})` : base);
                switch (kRt.kind) {
                  case "int":
                    parts.push(`bitNot(${kSql})`);
                    types.push(rtSqlType(kRt));
                    break;
                  case "float":
                  case "decimal":
                    parts.push(`negate(${kSql})`);
                    types.push(rtSqlType(kRt));
                    break;
                  case "bool":
                    parts.push(`not(${kSql})`);
                    types.push(rtSqlType(kRt));
                    break;
                  case "date": {
                    const conv = kRt.text === "Date32" ? "toInt32" : "toUInt16";
                    parts.push(`bitNot(${conv}(${kSql}))`);
                    types.push(wrapN(kRt.text === "Date32" ? "Int32" : "UInt16"));
                    break;
                  }
                  case "time": {
                    const conv = kRt.text.startsWith("DateTime64") ? "reinterpretAsInt64" : "toUInt32";
                    parts.push(`bitNot(${conv}(${kSql}))`);
                    types.push(wrapN(kRt.text.startsWith("DateTime64") ? "Int64" : "UInt32"));
                    break;
                  }
                  case "enum":
                    parts.push(`bitNot(toInt16(${kSql}))`);
                    types.push(wrapN("Int16"));
                    break;
                  default:
                    if (kRt.kind === "ip" && kRt.text === "IPv4") {
                      parts.push(`bitNot(toUInt32(${kSql}))`);
                      types.push(wrapN("UInt32"));
                    } else {
                      fail("E-CAPABILITY", `synthesizeMv() does not support mixed-direction ${leaf.kernel}() key of type ${kRt.text}.`);
                    }
                }
              }
            }
            const bySql = parts.length === 1 ? parts[0]! : `tuple(${parts.join(", ")})`;
            const byType = parts.length === 1 ? types[0]! : typeText(`Tuple(${types.join(", ")})`);
            const fn = `${maximize ? "argMax" : "argMin"}OrNull${condU8 ? "If" : ""}`;
            return singleResult(
              {
                colName,
                stateType: condU8 ? `AggregateFunction(${fn}, ${valType}, ${byType}, UInt8)` : `AggregateFunction(${fn}, ${valType}, ${byType})`,
                outputType: rtSqlType(outRt),
                stateSql: condU8 ? `${fn}State(${valSql}, ${bySql}, ${condU8})` : `${fn}State(${valSql}, ${bySql})`,
              },
              `${fn}Merge(\`_mv_t\`.${quote(colName)})`,
              outRt,
            );
          }
          const keys = rawArgRts.slice(1);
          const keyRawSqls = argAliases.slice(1).map((a) => `\`_mv_s\`.${quote(a)}`);
          const keySqls = keyRawSqls.map((s, i) => (keys[i]!.kind === "bool" ? `CAST(${s} AS ${rtSqlType(keys[i]!)})` : s));
          const conds: string[] = condU8 ? [condU8] : [];
          if (keys.length > 1) {
            for (let i = 0; i < keys.length; i++) {
              if (keys[i]!.nullable) conds.push(`isNotNull(${keySqls[i]!})`);
            }
          }
          const condExpr = conds.length > 1 ? `(${conds.map((c) => `(${c})`).join(" AND ")})` : conds[0];
          let bySql: string;
          let byType: string;
          if (keys.length === 1) {
            bySql = keySqls[0]!;
            byType = rtSqlType(keys[0]!);
          } else {
            const parts: string[] = [];
            const types: string[] = [];
            for (let i = 0; i < keys.length; i++) {
              const kRt = keys[i]!;
              const kSql = keySqls[i]!;
              if (kRt.kind === "float") {
                const g = leaf.kernel === "argMax" ? `NOT isNaN(${kSql})` : `isNaN(${kSql})`;
                parts.push(kRt.nullable ? `ifNull(${g}, 0)` : g);
                types.push("UInt8");
              }
              parts.push(kSql);
              types.push(rtSqlType(kRt));
            }
            bySql = `tuple(${parts.join(", ")})`;
            byType = typeText(`Tuple(${types.join(", ")})`);
          }
          const fn = `${leaf.kernel}OrNull${condExpr ? "If" : ""}`;
          return singleResult(
            {
              colName,
              stateType: condExpr ? `AggregateFunction(${fn}, ${valType}, ${byType}, UInt8)` : `AggregateFunction(${fn}, ${valType}, ${byType})`,
              outputType: rtSqlType(outRt),
              stateSql: condExpr ? `${fn}State(${valSql}, ${bySql}, ${condExpr})` : `${fn}State(${valSql}, ${bySql})`,
            },
            `${fn}Merge(\`_mv_t\`.${quote(colName)})`,
            outRt,
          );
        }

        case "first":
        case "last": {
          const valRawSql = `\`_mv_s\`.${quote(argAliases[0]!)}`;
          const valSql = rt0.kind === "bool" ? `CAST(${valRawSql} AS ${rtSqlType(rt0)})` : valRawSql;
          const valType = rtSqlType(rt0);
          const outRt = rt0.kind === "array" || rt0.kind === "map" ? rt0 : nullable(rt0, true);
          const colName = allocStateCol(`${namePrefix}_state`);
          const ord = leaf.options.orderBy;
          if (!ord?.length) {
            const fn = `anyOrNull${condU8 ? "If" : ""}`;
            return singleResult(
              {
                colName,
                stateType: condU8 ? `AggregateFunction(${fn}, ${valType}, UInt8)` : `AggregateFunction(${fn}, ${valType})`,
                outputType: rtSqlType(outRt),
                stateSql: condU8 ? `${fn}State(${valSql}, ${condU8})` : `${fn}State(${valSql})`,
              },
              `${fn}Merge(\`_mv_t\`.${quote(colName)})`,
              outRt,
            );
          }
          const reversed = ord[0]!.dir === "desc";
          const parts: string[] = [];
          const types: string[] = [];
          for (const key of ord) {
            const kRt = typeOf(key.expr);
            const kAlias = addPreExpr("o", key.expr);
            const kRaw = `\`_mv_s\`.${quote(kAlias)}`;
            const kSql = kRt.kind === "bool" ? `CAST(${kRaw} AS ${rtSqlType(kRt)})` : kRaw;
            const plain = key.nulls === (reversed ? "first" : "last");
            if (kRt.nullable) {
              parts.push(`${plain ? "isNull" : "isNotNull"}(${kSql})`);
              types.push("UInt8");
            }
            if (kRt.kind === "float") {
              parts.push(`${plain ? "isNaN" : "NOT isNaN"}(${kSql})`);
              types.push(kRt.nullable ? "Nullable(UInt8)" : "UInt8");
            }
            if (key.dir === ord[0]!.dir) {
              parts.push(kSql);
              types.push(rtSqlType(kRt));
            } else {
              const n = kRt.nullable;
              const wrapN = (base: string): string => (n ? `Nullable(${base})` : base);
              switch (kRt.kind) {
                case "int":
                  parts.push(`bitNot(${kSql})`);
                  types.push(rtSqlType(kRt));
                  break;
                case "float":
                case "decimal":
                  parts.push(`negate(${kSql})`);
                  types.push(rtSqlType(kRt));
                  break;
                case "bool":
                  parts.push(`not(${kSql})`);
                  types.push(rtSqlType(kRt));
                  break;
                case "date": {
                  const conv = kRt.text === "Date32" ? "toInt32" : "toUInt16";
                  parts.push(`bitNot(${conv}(${kSql}))`);
                  types.push(wrapN(kRt.text === "Date32" ? "Int32" : "UInt16"));
                  break;
                }
                case "time": {
                  const conv = kRt.text.startsWith("DateTime64") ? "reinterpretAsInt64" : "toUInt32";
                  parts.push(`bitNot(${conv}(${kSql}))`);
                  types.push(wrapN(kRt.text.startsWith("DateTime64") ? "Int64" : "UInt32"));
                  break;
                }
                case "enum":
                  parts.push(`bitNot(toInt16(${kSql}))`);
                  types.push(wrapN("Int16"));
                  break;
                default:
                  if (kRt.kind === "ip" && kRt.text === "IPv4") {
                    parts.push(`bitNot(toUInt32(${kSql}))`);
                    types.push(wrapN("UInt32"));
                  } else {
                    fail("E-CAPABILITY", `synthesizeMv() does not support mixed-direction ${leaf.kernel}() key of type ${kRt.text}.`);
                  }
              }
            }
          }
          const tupleSql = `tuple(${parts.join(", ")})`;
          const tupleType = typeText(`Tuple(${types.join(", ")})`);
          const least = (leaf.kernel === "first") !== reversed;
          const fn = `${least ? "argMin" : "argMax"}OrNull${condU8 ? "If" : ""}`;
          return singleResult(
            {
              colName,
              stateType: condU8 ? `AggregateFunction(${fn}, ${valType}, ${tupleType}, UInt8)` : `AggregateFunction(${fn}, ${valType}, ${tupleType})`,
              outputType: rtSqlType(outRt),
              stateSql: condU8 ? `${fn}State(${valSql}, ${tupleSql}, ${condU8})` : `${fn}State(${valSql}, ${tupleSql})`,
            },
            `${fn}Merge(\`_mv_t\`.${quote(colName)})`,
            outRt,
          );
        }

        default:
          return fail("E-CAPABILITY", `synthesizeMv() does not support reduction ${leaf.kernel}().`);
      }
    };

    // Process each declared measure in agg.measures.
    const measureRewrites: Named[] = [];
    let needsPostStage = postNodes.some((n) => n.kind !== "annotate" && n.kind !== "expect");
    for (const [mName, mExpr] of agg.measures) {
      let leafIdx = 0;
      const directLeaf = mExpr.kind === "agg";
      const { rewritten } = rewriteMeasureExpr(mExpr, (leaf) => {
        const prefix = directLeaf ? mName : `${mName}_s${leafIdx++}`;
        const synth = synthesizeLeaf(leaf, prefix, directLeaf ? mName : undefined);
        allStateSlots.push(...synth.slots);
        baseMergeCols.push(...synth.baseCols);
        if (!directLeaf || synth.postNode.kind !== "col" || synth.postNode.name !== mName) {
          needsPostStage = true;
        }
        return synth.postNode;
      });
      if (!directLeaf) needsPostStage = true;
      measureRewrites.push(Object.freeze([mName, rewritten] as const));
    }

    // ---- 4. Compile pre-aggregate source SQL (inlining all static literal constants L8-safely) ----
    let preSource: PlanNode = agg.source;
    if (preFilters.length > 0) {
      preSource = Object.freeze({ kind: "filter", source: preSource, predicates: Object.freeze(preFilters) });
    }
    if (preExprs.length === 0) {
      preExprs.push(Object.freeze(["_mv_one", Object.freeze({ kind: "lit", type: "UInt8", value: "1" })] as const));
    }
    const preProject: PlanNode = Object.freeze({
      kind: "project",
      source: preSource,
      mode: "select",
      exprs: Object.freeze(preExprs),
    });
    const preCompiled = compile(preProject, sources, new Map(), undefined, { rewrites: false });
    const preSql = inlineBakedParams(preCompiled);

    // ---- 5. Emit DDL (CREATE TABLE, CREATE MATERIALIZED VIEW, backfillSql, combined ddl) ----
    const clusterClause = clusterName ? ` ON CLUSTER ${quote(clusterName)}` : "";
    const fqTarget = `${quote(targetDb)}.${quote(targetTable)}`;
    const fqView = `${quote(targetDb)}.${quote(targetView)}`;

    const ddlColumns: string[] = [
      ...keyInfos.map((k) => `  ${quote(k.name)} ${k.typeText}`),
      ...allStateSlots.map((s) => `  ${quote(s.colName)} ${s.stateType}`),
    ];
    const orderByClause = orderByCols.length > 0
      ? `(${orderByCols.map((c) => quote(c)).join(", ")})`
      : "tuple()";
    const tableLines = [
      `CREATE TABLE IF NOT EXISTS ${fqTarget}${clusterClause} (`,
      ddlColumns.join(",\n"),
      ")",
      "ENGINE = AggregatingMergeTree()",
      ...(partitionBySql ? [`PARTITION BY ${partitionBySql}`] : []),
      `ORDER BY ${orderByClause}`,
      ...(hasNullableOrderKey ? ["SETTINGS allow_nullable_key = 1"] : []),
    ];
    const tableDdl = `${tableLines.join("\n")};`;

    const mvSelectItems: string[] = [
      ...keyInfos.map((k) => `  ${k.mvSelectExpr} AS ${quote(k.name)}`),
      ...allStateSlots.map((s) => `  ${s.stateSql} AS ${quote(s.colName)}`),
    ];
    const mvGroupBy = keyInfos.length > 0
      ? `\nGROUP BY ${keyInfos.map((k) => k.mvSelectExpr).join(", ")}`
      : "";
    const mvSelectSql = `SELECT\n${mvSelectItems.join(",\n")}\nFROM (${preSql}) AS \`_mv_s\`${mvGroupBy}`;

    const mvAtomicClause = options?.populateAtomically ? "\nSETTINGS materialized_views_populate_atomically = 1" : "";
    const viewDdl = `CREATE MATERIALIZED VIEW IF NOT EXISTS ${fqView}${clusterClause} TO ${fqTarget} AS\n${mvSelectSql}${mvAtomicClause};`;
    const backfillSql = `INSERT INTO ${fqTarget}\n${mvSelectSql};`;
    const commentedBackfill = backfillSql
      .split("\n")
      .map((line) => `-- ${line}`)
      .join("\n");

    const ddl = [
      `-- Synthesized by chdf synthesizeMv (planHash: ${pHash})`,
      "-- Administrator-applied offline DDL; chdf never executes DDL at runtime (SECURITY.md, L10).",
      tableDdl,
      "",
      viewDdl,
      "",
      "-- Optional historical backfill (review before running against production tables):",
      commentedBackfill,
      "",
    ].join("\n");

    // ---- 6. Emit L9-normalized rollupReadSql (base merge + composite measures + postNodes) ----
    const baseSelectItems: string[] = [
      ...keyInfos.map((k) => `\`_mv_t\`.${quote(k.name)} AS ${quote(k.name)}`),
      ...baseMergeCols.map((m) => `${m.mergeSql} AS ${quote(m.name)}`),
    ];
    const baseGroupBy = keyInfos.length > 0
      ? ` GROUP BY ${keyInfos.map((k) => `\`_mv_t\`.${quote(k.name)}`).join(", ")}`
      : "";
    const baseRollupSql = `SELECT ${baseSelectItems.join(", ")} FROM ${fqTarget} AS \`_mv_t\`${baseGroupBy}`;

    let rollupReadSql: string;
    if (!needsPostStage) {
      rollupReadSql = baseRollupSql;
    } else {
      const baseCols: Col[] = [
        ...keyInfos.map((k) => Object.freeze({ name: k.name, rt: k.rt })),
        ...baseMergeCols.map((m) => Object.freeze({ name: m.name, rt: m.rt })),
      ];
      const baseScan: PlanNode = Object.freeze({
        kind: "scan",
        database: "_mv_base",
        table: "_mv_base",
        final: false,
      });
      const aggOutProject: PlanNode = Object.freeze({
        kind: "project",
        source: baseScan,
        mode: "select",
        exprs: Object.freeze([
          ...keyInfos.map((k) => Object.freeze([k.name, Object.freeze({ kind: "col", name: k.name })] as const)),
          ...measureRewrites,
        ]),
      });
      const postRoot = reattachPostNodes(aggOutProject, postNodes);
      const postSources = new Map<string, readonly Col[]>([
        [sourceKey("_mv_base", "_mv_base"), baseCols],
      ]);
      const postCompiled = compile(postRoot, postSources, new Map(), undefined, { rewrites: false });
      const postSql = inlineBakedParams(postCompiled);
      const placeholder = sourceKey("_mv_base", "_mv_base");
      rollupReadSql = postSql.replace(placeholder, () => `(${baseRollupSql})`);
    }

    // ---- 7. Build result metadata & TableInfo catalog descriptor ----
    const columns = Object.freeze([
      ...keyInfos.map((k) =>
        Object.freeze({
          name: k.name,
          stateType: k.typeText,
          outputType: k.typeText,
          role: "key" as const,
        }),
      ),
      ...allStateSlots.map((s) =>
        Object.freeze({
          name: s.colName,
          stateType: s.stateType,
          outputType: s.outputType,
          role: "state" as const,
        }),
      ),
    ]);

    const tableSpecColumns: ColumnInfo[] = columns.map((col, idx) =>
      Object.freeze({
        name: col.name,
        position: idx + 1,
        typeText: col.stateType,
        dtype: parseDtype(col.stateType),
        keys: Object.freeze({
          primary: orderBySet.has(col.name),
          sorting: orderBySet.has(col.name),
          partition: partitionColNames.has(col.name),
          sampling: false,
        }),
        domain: Object.freeze({}),
      }),
    );

    const tableSpec: TableInfo = Object.freeze({
      database: targetDb,
      table: targetTable,
      engine: "AggregatingMergeTree",
      comment: `Synthesized MV target for ${scan.database}.${scan.table} (planHash: ${pHash})`,
      sortingKey: Object.freeze([...orderByCols]),
      primaryKey: Object.freeze([...orderByCols]),
      ...(partitionBySql ? { partitionKey: partitionBySql } : {}),
      columns: Object.freeze(tableSpecColumns),
      constraints: Object.freeze([]),
      roles: Object.freeze({
        inferred: Object.freeze(orderByCols.length ? { entityKeys: Object.freeze([...orderByCols]) } : {}),
        annotated: Object.freeze({}),
      }),
    });

    const srcColTypes = new Map<string, string>();
    for (const c of scanCols) {
      if (c.rt.text) srcColTypes.set(c.name, rtSqlType(c.rt));
    }

    const result: MvSynthesisResult = Object.freeze({
      mode: "incremental" as const,
      planHash: pHash,
      source: Object.freeze({ database: scan.database, table: scan.table }),
      target: Object.freeze({ database: targetDb, table: targetTable, view: targetView }),
      tableDdl,
      viewDdl,
      backfillSql,
      ddl,
      rollupReadSql,
      columns,
      tableSpec,
    });
    if (srcColTypes.size > 0) MV_SOURCE_SCHEMA.set(result, srcColTypes);
    return result;
  },
);

// ---- Wave D2 (ADR 0238): Refreshable Materialized Views & Partition Backfills ----

const RMV_INTERVAL_POS_RE = /^([1-9]\d*)\s+(SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|QUARTER|YEAR)S?$/i;
const RMV_INTERVAL_ZERO_RE = /^(\d+)\s+(SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|QUARTER|YEAR)S?$/i;
const DDL_SETTING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_SETTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function validateIntervalLiteral(raw: unknown, label: string, allowZero = false): string {
  if (typeof raw !== "string") {
    fail("E-TYPE", `${label} must be a ClickHouse interval string (e.g. "5 MINUTE", "1 HOUR").`);
  }
  const trimmed = raw.trim();
  const m = (allowZero ? RMV_INTERVAL_ZERO_RE : RMV_INTERVAL_POS_RE).exec(trimmed);
  if (!m) {
    fail("E-TYPE", `${label} ${JSON.stringify(raw)} is not a valid ClickHouse interval (expected "${allowZero ? "0+" : "1+"} SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|QUARTER|YEAR").`);
  }
  return `${m[1]!} ${m[2]!.toUpperCase()}`;
}

function formatDdlSettingsClause(raw: unknown, label: string): string | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    fail("E-TYPE", `${label} must be a plain object mapping setting names to string, number, or boolean values.`);
  }
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === undefined) continue;
    if (FORBIDDEN_SETTING_KEYS.has(k) || !DDL_SETTING_NAME_RE.test(k) || k.startsWith("param_")) {
      fail("E-TYPE", `Invalid setting name ${JSON.stringify(k)} in ${label}.`);
    }
    if (typeof v === "boolean") pairs.push(`${k} = ${v ? 1 : 0}`);
    else if (typeof v === "number") {
      if (!Number.isFinite(v)) fail("E-TYPE", `Setting ${JSON.stringify(k)} in ${label} must be a finite number.`);
      pairs.push(`${k} = ${String(v)}`);
    } else if (typeof v === "string") {
      if (/[\0\r\n]/.test(v)) fail("E-TYPE", `Setting ${JSON.stringify(k)} in ${label} must be a single-line string without CR, LF, or NUL.`);
      pairs.push(`${k} = '${escapeSqlString(v)}'`);
    } else {
      fail("E-TYPE", `Setting ${JSON.stringify(k)} in ${label} must be a string, number, or boolean.`);
    }
  }
  return pairs.length > 0 ? pairs.join(", ") : undefined;
}

function parsePartitionExprForCols(
  rawPartOpt: string | readonly string[],
  colByName: ReadonlyMap<string, { readonly name: string; readonly rt: RType; readonly typeText: string }>,
  caller: string,
): { readonly sql: string; readonly cols: readonly string[]; readonly firstCol: string; readonly fn?: string } {
  const avail = [...colByName.keys()].join(", ") || "none";
  const parseRef = (raw: string): string | undefined => {
    const s = raw.trim();
    if (colByName.has(s)) return s;
    if (s.length >= 2 && s.startsWith("`") && s.endsWith("`")) {
      const inner = s.slice(1, -1);
      let unescaped = "";
      for (let i = 0; i < inner.length; i++) {
        const ch = inner[i]!;
        if (ch === "`") {
          if (inner[i + 1] !== "`") return undefined;
          unescaped += "`";
          i++;
        } else unescaped += ch;
      }
      if (colByName.has(unescaped)) return unescaped;
    }
    return undefined;
  };
  const parseTzArg = (raw: string, ctx: string): string => {
    const m = /^'([^'\\]+)'$/.exec(raw.trim());
    if (!m) fail("E-TYPE", `${caller} partitionBy ${JSON.stringify(ctx)} timezone argument must be a single-quoted IANA time-zone name.`);
    return tzName(m[1]!);
  };
  const checkTemporal = (fn: string, col: string, hasTz: boolean, ctx: string): void => {
    const info = colByName.get(col)!;
    const kind = info.rt.kind;
    if (fn === "toStartOfHour") {
      if (kind !== "time") fail("E-TYPE", `${caller} partitionBy ${JSON.stringify(ctx)} requires DateTime/DateTime64 column, got ${info.typeText}.`);
      return;
    }
    if (kind !== "date" && kind !== "time") {
      fail("E-TYPE", `${caller} partitionBy ${JSON.stringify(ctx)} requires temporal column (Date/Date32/DateTime/DateTime64), got ${info.typeText}.`);
    }
    if (hasTz && kind === "date" && DATE_NO_TZ_PARTITION_FNS.has(fn)) {
      fail("E-TYPE", `${caller} partitionBy ${JSON.stringify(ctx)} forbids timezone on ${info.typeText} column ${JSON.stringify(col)}.`);
    }
  };
  const parseItem = (raw: string): { readonly sql: string; readonly col: string; readonly fn?: string } => {
    const s = raw.trim();
    if (!s) fail("E-TYPE", `${caller} partitionBy element must be non-empty.`);
    const direct = parseRef(s);
    if (direct !== undefined) return { sql: quote(direct), col: direct };
    const fm = /^([A-Za-z_][A-Za-z0-9_]*)\((.*)\)$/.exec(s);
    const fn = fm?.[1];
    const args = fm ? splitPartitionArgs(fm[2]!) : undefined;
    if (!fn || !args) {
      fail("E-TYPE", `${caller} partitionBy ${JSON.stringify(s)} must be a column name or valid time-partitioning function (available: ${avail}).`);
    }
    if (fn === "toStartOfWeek") {
      const col = parseRef(args[0]!);
      if (!col) fail("E-TYPE", `${caller} partitionBy ${JSON.stringify(s)} references unknown column ${JSON.stringify(args[0]!)}.`);
      if (args.length === 1) { checkTemporal(fn, col, false, s); return { sql: `toStartOfWeek(${quote(col)})`, col, fn }; }
      if (args.length === 2 || args.length === 3) {
        if (!/^[0-9]$/.test(args[1]!)) fail("E-TYPE", `${caller} partitionBy ${JSON.stringify(s)} invalid week mode ${JSON.stringify(args[1]!)}.`);
        if (args.length === 2) { checkTemporal(fn, col, false, s); return { sql: `toStartOfWeek(${quote(col)}, ${args[1]!})`, col, fn }; }
        const tz = parseTzArg(args[2]!, s);
        checkTemporal(fn, col, true, s);
        return { sql: `toStartOfWeek(${quote(col)}, ${args[1]!}, '${tz}')`, col, fn };
      }
      fail("E-TYPE", `${caller} partitionBy toStartOfWeek takes 1 to 3 arguments.`);
    }
    if (TZ_PARTITION_FNS.has(fn) && (args.length === 1 || args.length === 2)) {
      const col = parseRef(args[0]!);
      if (!col) fail("E-TYPE", `${caller} partitionBy ${JSON.stringify(s)} references unknown column ${JSON.stringify(args[0]!)}.`);
      if (args.length === 1) { checkTemporal(fn, col, false, s); return { sql: `${fn}(${quote(col)})`, col, fn }; }
      const tz = parseTzArg(args[1]!, s);
      checkTemporal(fn, col, true, s);
      return { sql: `${fn}(${quote(col)}, '${tz}')`, col, fn };
    }
    return fail("E-TYPE", `${caller} partitionBy ${JSON.stringify(s)} must be a column name or valid time-partitioning function (available: ${avail}).`);
  };

  if (Array.isArray(rawPartOpt)) {
    if (rawPartOpt.length === 0 || !rawPartOpt.every((el) => typeof el === "string" && el.trim().length > 0)) {
      fail("E-TYPE", `${caller} partitionBy array must contain non-empty strings.`);
    }
    const parsed = rawPartOpt.map(parseItem);
    return {
      sql: parsed.length === 1 ? parsed[0]!.sql : `tuple(${parsed.map((p) => p.sql).join(", ")})`,
      cols: parsed.map((p) => p.col),
      firstCol: parsed[0]!.col,
      ...(parsed.length === 1 && parsed[0]!.fn ? { fn: parsed[0]!.fn } : {}),
    };
  }
  if (typeof rawPartOpt === "string") {
    const s = rawPartOpt.trim();
    if (!s) fail("E-TYPE", `${caller} partitionBy must be non-empty.`);
    const direct = parseRef(s);
    if (direct !== undefined) return { sql: quote(direct), cols: [direct], firstCol: direct };
    const tm = /^(?:tuple\s*)?\((.*)\)$/.exec(s);
    if (tm) {
      const parts = splitPartitionArgs(tm[1]!);
      if (!parts || parts.length === 0) fail("E-TYPE", `${caller} partitionBy ${JSON.stringify(s)} is not a valid tuple expression.`);
      const parsed = parts.map(parseItem);
      return {
        sql: parsed.length === 1 ? parsed[0]!.sql : `tuple(${parsed.map((p) => p.sql).join(", ")})`,
        cols: parsed.map((p) => p.col),
        firstCol: parsed[0]!.col,
        ...(parsed.length === 1 && parsed[0]!.fn ? { fn: parsed[0]!.fn } : {}),
      };
    }
    const parsed = parseItem(s);
    return { sql: parsed.sql, cols: [parsed.col], firstCol: parsed.col, ...(parsed.fn ? { fn: parsed.fn } : {}) };
  }
  return fail("E-TYPE", `${caller} partitionBy must be a non-empty string or string array.`);
}

function synthesizeRefreshableMv(frame: Fr, options: MvSynthesisOptions): MvSynthesisResult {
  const rawRefresh = options.refresh;
  if (!rawRefresh || typeof rawRefresh !== "object" || Array.isArray(rawRefresh)) {
    fail("E-TYPE", 'synthesizeMv({ mode: "refreshable" }) requires a { refresh } options object.');
  }
  const ref = given(rawRefresh, "synthesizeMv refresh", "every", "after", "offset", "randomize", "dependsOn", "settings", "append", "empty") as MvRefreshOptions;
  const hasEvery = ref.every !== undefined;
  const hasAfter = ref.after !== undefined;
  if (hasEvery === hasAfter) {
    fail("E-TYPE", "synthesizeMv({ refresh }) requires exactly one of 'every' or 'after' (ClickHouse forbids combining EVERY and AFTER).");
  }
  if (hasAfter && ref.offset !== undefined) {
    fail("E-TYPE", "synthesizeMv({ refresh }) allows 'offset' only with 'every', not 'after'.");
  }
  if (ref.append !== undefined && typeof ref.append !== "boolean") {
    fail("E-TYPE", "synthesizeMv({ refresh: { append } }) must be a boolean.");
  }
  if (ref.empty !== undefined && typeof ref.empty !== "boolean") {
    fail("E-TYPE", "synthesizeMv({ refresh: { empty } }) must be a boolean.");
  }
  const everySql = hasEvery ? validateIntervalLiteral(ref.every, "refresh.every", false) : undefined;
  const afterSql = hasAfter ? validateIntervalLiteral(ref.after, "refresh.after", false) : undefined;
  const offsetSql = ref.offset !== undefined ? validateIntervalLiteral(ref.offset, "refresh.offset", true) : undefined;
  const randomizeSql = ref.randomize !== undefined ? validateIntervalLiteral(ref.randomize, "refresh.randomize", true) : undefined;
  const mergedSettings = options.populateAtomically
    ? { ...(ref.settings ?? {}), materialized_views_populate_atomically: 1 }
    : ref.settings;
  const settingsClause = formatDdlSettingsClause(mergedSettings, "refresh.settings");

  // Walk plan iteratively (L13): collect scans and refuse raw SQL nodes.
  const plan = frame.toIR();
  const scans: Extract<PlanNode, { kind: "scan" }>[] = [];
  const todo: unknown[] = [plan.root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const kind = (cur as { kind?: unknown }).kind;
    if (kind === "scan") scans.push(cur as Extract<PlanNode, { kind: "scan" }>);
    if (kind === "raw" || kind === "rawQuery") {
      fail("E-CAPABILITY", `synthesizeMv({ mode: "refreshable" }) does not support raw SQL (${String(kind)}) in a materialized view definition.`);
    }
    for (const v of Array.isArray(cur) ? cur : Object.values(cur)) todo.push(v);
  }
  const primaryScan = scans[0];
  if (!primaryScan) {
    fail("E-CAPABILITY", 'synthesizeMv({ mode: "refreshable" }) requires at least one table scan source.');
  }

  // Compile full query SQL and inline author-baked params (refusing unbound params loudly).
  const compiled = frame.sql();
  if (compiled.unbound.length > 0) {
    fail(
      "E-CAPABILITY",
      `synthesizeMv({ mode: "refreshable" }) forbids unbound query parameters (${compiled.unbound.map((p) => p.name).join(", ")}): ClickHouse MATERIALIZED VIEW definitions forbid query parameters.`,
    );
  }
  const selectSql = inlineBakedParams(compiled);
  const pHash = compiled.planHash;
  const shortHash = pHash.slice(0, 8);

  const targetDb = options.database !== undefined ? ident(options.database) : ident(primaryScan.database);
  const targetTable = options.tableName !== undefined ? ident(options.tableName) : ident(`${primaryScan.table}_mv_${shortHash}_target`);
  const targetView = options.viewName !== undefined ? ident(options.viewName) : ident(`${primaryScan.table}_mv_${shortHash}`);
  const clusterName = options.onCluster !== undefined ? ident(options.onCluster) : undefined;

  let dependsOnSql: string | undefined;
  if (ref.dependsOn !== undefined) {
    if (!Array.isArray(ref.dependsOn)) {
      fail("E-TYPE", "synthesizeMv({ refresh: { dependsOn } }) must be an array of table/view names.");
    }
    const deps: string[] = [];
    for (const dep of ref.dependsOn) {
      if (typeof dep !== "string" || !dep.trim()) {
        fail("E-TYPE", "synthesizeMv({ refresh: { dependsOn } }) entries must be non-empty strings.");
      }
      const dot = dep.indexOf(".");
      if (dot < 0) deps.push(`${quote(targetDb)}.${quote(ident(dep))}`);
      else if (dot === 0 || dot === dep.length - 1 || dep.indexOf(".", dot + 1) >= 0) {
        fail("E-NAME", `Invalid refresh.dependsOn name ${JSON.stringify(dep)}: expected "database.name" or "name".`);
      } else {
        deps.push(`${quote(ident(dep.slice(0, dot)))}.${quote(ident(dep.slice(dot + 1)))}`);
      }
    }
    if (deps.length > 0) dependsOnSql = deps.join(", ");
  }

  // Require concrete output types for the MergeTree target table.
  if (frame.cols.length === 0) {
    fail("E-TYPE", 'synthesizeMv({ mode: "refreshable" }) requires known output columns and types.');
  }
  const outCols = frame.cols.map((c) => ({
    name: c.name,
    rt: c.rt,
    typeText: rtSqlType(c.rt),
  }));
  const outColByName = new Map(outCols.map((c) => [c.name, c]));

  let orderByCols: string[];
  if (options.orderBy !== undefined) {
    if (!Array.isArray(options.orderBy) || !options.orderBy.every((k) => typeof k === "string")) {
      fail("E-TYPE", "synthesizeMv() orderBy must be an array of output column names.");
    }
    const seenOrd = new Set<string>();
    for (const k of options.orderBy) {
      if (!outColByName.has(k)) {
        fail("E-TYPE", `synthesizeMv() orderBy column ${JSON.stringify(k)} is not an output column (available: ${outCols.map((c) => c.name).join(", ")}).`);
      }
      if (seenOrd.has(k)) fail("E-TYPE", `synthesizeMv() orderBy contains duplicate column ${JSON.stringify(k)}.`);
      seenOrd.add(k);
    }
    orderByCols = [...options.orderBy];
  } else {
    orderByCols = [];
  }
  const orderBySet = new Set(orderByCols);
  const hasNullableOrderKey = orderByCols.some((n) => outColByName.get(n)?.rt.nullable === true);

  let partitionBySql: string | undefined;
  const partitionColNames = new Set<string>();
  if (options.partitionBy !== undefined) {
    const parsedPart = parsePartitionExprForCols(options.partitionBy, outColByName, "synthesizeMv()");
    partitionBySql = parsedPart.sql;
    for (const c of parsedPart.cols) partitionColNames.add(c);
  }

  const clusterClause = clusterName ? ` ON CLUSTER ${quote(clusterName)}` : "";
  const fqTarget = `${quote(targetDb)}.${quote(targetTable)}`;
  const fqView = `${quote(targetDb)}.${quote(targetView)}`;
  const orderByClause = orderByCols.length > 0 ? `(${orderByCols.map((c) => quote(c)).join(", ")})` : "tuple()";

  const tableLines = [
    `CREATE TABLE IF NOT EXISTS ${fqTarget}${clusterClause} (`,
    outCols.map((c) => `  ${quote(c.name)} ${c.typeText}`).join(",\n"),
    ")",
    "ENGINE = MergeTree()",
    ...(partitionBySql ? [`PARTITION BY ${partitionBySql}`] : []),
    `ORDER BY ${orderByClause}`,
    ...(hasNullableOrderKey ? ["SETTINGS allow_nullable_key = 1"] : []),
  ];
  const tableDdl = `${tableLines.join("\n")};`;

  const refreshLine = everySql
    ? `REFRESH EVERY ${everySql}${offsetSql ? ` OFFSET ${offsetSql}` : ""}`
    : `REFRESH AFTER ${afterSql!}`;
  const viewLines = [
    `CREATE MATERIALIZED VIEW IF NOT EXISTS ${fqView}${clusterClause}`,
    refreshLine,
    ...(randomizeSql ? [`RANDOMIZE FOR ${randomizeSql}`] : []),
    ...(dependsOnSql ? [`DEPENDS ON ${dependsOnSql}`] : []),
    ...(settingsClause ? [`SETTINGS ${settingsClause}`] : []),
    ...(ref.append ? ["APPEND"] : []),
    `TO ${fqTarget}${ref.empty ? "\nEMPTY" : ""}`,
    "AS",
    `${selectSql};`,
  ];
  const viewDdl = viewLines.join("\n");
  const backfillSql = `INSERT INTO ${fqTarget}\n${selectSql};`;
  const ddl = [
    `-- Synthesized by chdf synthesizeMv (mode: refreshable, planHash: ${pHash})`,
    "-- Administrator-applied offline DDL; chdf never executes DDL at runtime (SECURITY.md, L10).",
    tableDdl,
    "",
    viewDdl,
    "",
    "-- Optional initial backfill (review before running against production tables):",
    ...backfillSql.split("\n").map((line) => `-- ${line}`),
    "",
  ].join("\n");

  const rollupReadSql = `SELECT ${outCols.map((c) => quote(c.name)).join(", ")} FROM ${fqTarget}`;

  const columns = Object.freeze(
    outCols.map((c) =>
      Object.freeze({
        name: c.name,
        stateType: c.typeText,
        outputType: c.typeText,
        role: (orderBySet.has(c.name) ? "key" : "value") as "key" | "value",
      }),
    ),
  );

  const tableSpecColumns: ColumnInfo[] = outCols.map((col, idx) =>
    Object.freeze({
      name: col.name,
      position: idx + 1,
      typeText: col.typeText,
      dtype: parseDtype(col.typeText),
      keys: Object.freeze({
        primary: orderBySet.has(col.name),
        sorting: orderBySet.has(col.name),
        partition: partitionColNames.has(col.name),
        sampling: false,
      }),
      domain: Object.freeze({}),
    }),
  );

  const tableSpec: TableInfo = Object.freeze({
    database: targetDb,
    table: targetTable,
    engine: "MergeTree",
    comment: `Synthesized Refreshable MV target for ${primaryScan.database}.${primaryScan.table} (planHash: ${pHash})`,
    sortingKey: Object.freeze([...orderByCols]),
    primaryKey: Object.freeze([...orderByCols]),
    ...(partitionBySql ? { partitionKey: partitionBySql } : {}),
    columns: Object.freeze(tableSpecColumns),
    constraints: Object.freeze([]),
    roles: Object.freeze({
      inferred: Object.freeze(orderByCols.length ? { entityKeys: Object.freeze([...orderByCols]) } : {}),
      annotated: Object.freeze({}),
    }),
  });

  const readFrame = sourceFrame(
    { kind: "scan", database: targetDb, table: targetTable, final: false },
    outCols.map((c) => Object.freeze({ name: c.name, rt: c.rt })),
    new Map(),
  ) as unknown as AnyFrame;

  const primaryScanFrame = frameFromNode(primaryScan, frame);
  const primaryScanCols =
    primaryScanFrame.cols.length > 0
      ? primaryScanFrame.cols
      : resolveCatalogScanCols(options.catalog, primaryScan.database, primaryScan.table) ?? [];
  const srcColTypes = new Map<string, string>();
  for (const c of primaryScanCols) {
    if (c.rt.text) srcColTypes.set(c.name, rtSqlType(c.rt));
  }

  const result: MvSynthesisResult = Object.freeze({
    mode: "refreshable" as const,
    planHash: pHash,
    source: Object.freeze({ database: primaryScan.database, table: primaryScan.table }),
    target: Object.freeze({ database: targetDb, table: targetTable, view: targetView }),
    tableDdl,
    viewDdl,
    backfillSql,
    ddl,
    rollupReadSql,
    columns,
    tableSpec,
    readFrame,
  });
  if (srcColTypes.size > 0) MV_SOURCE_SCHEMA.set(result, srcColTypes);
  return result;
}

function partitionExprOutputType(fn: string | undefined, baseRt: RType): string {
  if (!fn) return rtSqlType(baseRt);
  switch (fn) {
    case "toYYYYMM":
    case "toYYYYMMDD":
      return "UInt32";
    case "toYear":
      return "UInt16";
    case "toMonth":
      return "UInt8";
    case "toDate":
    case "toStartOfMonth":
    case "toStartOfYear":
    case "toStartOfWeek":
      return "Date";
    case "toStartOfDay":
    case "toStartOfHour":
      return "DateTime";
    default:
      return rtSqlType(baseRt);
  }
}

function isDateValueLike(v: unknown): v is { readonly days: number; toISOString(): string } {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as { days?: unknown }).days === "number" &&
    typeof (v as { toISOString?: unknown }).toISOString === "function" &&
    !("ticks" in v)
  );
}

function isInstantValueLike(v: unknown): v is { readonly ticks: bigint; readonly precision: number; toISOString(): string } {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as { ticks?: unknown }).ticks === "bigint" &&
    typeof (v as { precision?: unknown }).precision === "number" &&
    typeof (v as { toISOString?: unknown }).toISOString === "function"
  );
}

function formatPartitionValue(v: unknown, sqlType: string, label: string): { readonly bindVal: BindValue; readonly literalSql: string; readonly display: string } {
  if (isDateValueLike(v)) {
    const text = civilDate(BigInt(v.days)).text;
    return { bindVal: text, literalSql: `CAST('${escapeSqlString(text)}' AS ${sqlType})`, display: text };
  }
  if (isInstantValueLike(v)) {
    const precMatch = /DateTime64\((\d)/.exec(sqlType);
    const text = instantWire(v.ticks, precMatch ? Number(precMatch[1]) : v.precision);
    return { bindVal: text, literalSql: `CAST('${escapeSqlString(text)}' AS ${sqlType})`, display: text };
  }
  if (typeof v === "bigint") {
    const s = v.toString();
    return { bindVal: v, literalSql: `CAST('${escapeSqlString(s)}' AS ${sqlType})`, display: s };
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) fail("E-TYPE", `${label} must be a finite number.`);
    const s = String(v);
    return { bindVal: v, literalSql: `CAST('${escapeSqlString(s)}' AS ${sqlType})`, display: s };
  }
  if (typeof v === "string") {
    if (/[\0\r\n]/.test(v)) fail("E-TYPE", `${label} must be a single-line string without CR, LF, or NUL.`);
    // Validate calendar date literals when slicing Date/Date32 columns.
    if (/^(?:Date|Date32)$/.test(sqlType)) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
      if (!m || civilDate(daysFromCivil(BigInt(m[1]!), BigInt(m[2]!), BigInt(m[3]!))).text !== v) {
        fail("E-TYPE", `${label} ${JSON.stringify(v)} is not a valid YYYY-MM-DD date.`);
      }
    }
    return { bindVal: v, literalSql: `CAST('${escapeSqlString(v)}' AS ${sqlType})`, display: v };
  }
  return fail("E-TYPE", `${label} must be a string, number, bigint, DateValue, or InstantValue.`);
}

function formatReplacePartitionId(raw: string): string {
  if (/^\d+$/.test(raw)) return raw;
  if (/^[A-Za-z0-9_-]{1,64}$/.test(raw)) return `'${raw}'`;
  return fail(
    "E-VALUE",
    `REPLACE PARTITION id ${JSON.stringify(raw)} contains unsafe characters (allowed: digits, ASCII letters, '_', '-').`,
  );
}

/**
 * Emit deterministic partition-chunked `INSERT` or atomic staging-table `REPLACE PARTITION`
 * backfill SQL plans from a chdf `Frame` (`@chdf/chdf/seal`, spec §12.5, decision 0238).
 *
 * Pure and synchronous (L10): zero I/O; emits L8-parameterized `ExecStatement[]` executable via `Connection.exec()`.
 */
export const synthesizeBackfill: (
  frame: AnyFrame,
  target: InsertIntoTarget | `${string}.${string}`,
  options: BackfillSynthesisOptions,
) => BackfillSynthesisResult = /* @__PURE__ */ takes(
  "synthesizeBackfill",
  "3 partitionColumn partitions mode columns partitionBy stagingDatabase stagingTablePrefix settings onCluster parameterized",
  (
    rawFrame: AnyFrame,
    rawTarget: InsertIntoTarget | `${string}.${string}`,
    rawOptions: BackfillSynthesisOptions,
  ): BackfillSynthesisResult => {
    if (!isFrame(rawFrame)) fail("E-TYPE", "synthesizeBackfill() requires a chdf Frame.");
    const frame = rawFrame as Fr;
    const opts = given(
      rawOptions,
      "synthesizeBackfill",
      "partitionColumn",
      "partitions",
      "mode",
      "columns",
      "partitionBy",
      "stagingDatabase",
      "stagingTablePrefix",
      "settings",
      "onCluster",
      "parameterized",
    ) as unknown as BackfillSynthesisOptions;

    const mode = opts.mode ?? "insert";
    if (mode !== "insert" && mode !== "replacePartition") {
      fail("E-TYPE", `synthesizeBackfill({ mode }) must be "insert" or "replacePartition", not ${JSON.stringify(mode)}.`);
    }
    const parameterized = opts.parameterized ?? true;
    if (typeof parameterized !== "boolean") {
      fail("E-TYPE", "synthesizeBackfill({ parameterized }) must be a boolean.");
    }

    // Resolve target database & table (L8).
    let targetDb: string | undefined;
    let targetTable: string;
    if (isFrame(rawTarget)) {
      let node: PlanNode | undefined = (rawTarget as Fr).node;
      while (node?.kind === "annotate") node = node.source;
      if (!node || node.kind !== "scan" || node.final || node.sample !== undefined) {
        fail("E-TYPE", "synthesizeBackfill() frame target must be a base table reference.");
      }
      targetDb = ident(node.database);
      targetTable = ident(node.table);
    } else if (typeof rawTarget === "string") {
      const dot = rawTarget.indexOf(".");
      if (dot <= 0 || dot === rawTarget.length - 1 || rawTarget.indexOf(".", dot + 1) >= 0) {
        fail("E-NAME", `synthesizeBackfill() target ${JSON.stringify(rawTarget)} must have "database.table" form.`);
      }
      targetDb = ident(rawTarget.slice(0, dot));
      targetTable = ident(rawTarget.slice(dot + 1));
    } else if (rawTarget !== null && typeof rawTarget === "object" && !Array.isArray(rawTarget)) {
      const spec = given(rawTarget, "synthesizeBackfill target", "database", "table") as { database?: unknown; table?: unknown };
      if (spec.table === undefined) fail("E-TYPE", "synthesizeBackfill() target requires 'table'.");
      targetTable = ident(userName(spec.table, "synthesizeBackfill target table"));
      targetDb = spec.database === undefined ? undefined : ident(userName(spec.database, "synthesizeBackfill target database"));
    } else {
      return fail("E-TYPE", 'synthesizeBackfill() target must be a base table Frame, "database.table", or { database?, table }.');
    }
    const fqTarget = targetDb !== undefined ? `${quote(targetDb)}.${quote(targetTable)}` : quote(targetTable);

    // Validate frame columns & partitionColumn.
    if (frame.cols.length === 0) {
      fail("E-TYPE", "synthesizeBackfill() requires known output columns on the source frame.");
    }
    const colInfoMap = new Map(frame.cols.map((c) => [c.name, { name: c.name, rt: c.rt, typeText: rtSqlType(c.rt) }]));
    const partCol = userName(opts.partitionColumn, "synthesizeBackfill({ partitionColumn })");
    const partColMeta = colInfoMap.get(partCol);
    if (!partColMeta) {
      const near = nearest(partCol, frame.cols.map((c) => c.name));
      fail("E-NAME", `Source frame has no partitionColumn ${JSON.stringify(partCol)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }

    let targetCols: readonly string[];
    if (opts.columns !== undefined) {
      if (!Array.isArray(opts.columns) || opts.columns.length !== frame.cols.length) {
        fail("E-TYPE", `synthesizeBackfill({ columns }) must match the source frame's ${frame.cols.length} columns.`);
      }
      const seenCols = new Set<string>();
      targetCols = opts.columns.map((c) => {
        const clean = userName(c, "synthesizeBackfill column");
        if (seenCols.has(clean)) fail("E-DUPCOL", `synthesizeBackfill({ columns }) contains duplicate column ${JSON.stringify(clean)}.`);
        seenCols.add(clean);
        return clean;
      });
    } else {
      targetCols = frame.cols.map((c) => c.name);
    }

    let partExprTemplate = `\`_chdf_bf\`.${quote(partCol)}`;
    let partParamType = partColMeta.typeText;
    if (opts.partitionBy !== undefined) {
      const parsed = parsePartitionExprForCols(opts.partitionBy, colInfoMap, "synthesizeBackfill()");
      if (parsed.cols.length !== 1 || parsed.firstCol !== partCol) {
        fail("E-TYPE", `synthesizeBackfill({ partitionBy }) must reference partitionColumn ${JSON.stringify(partCol)}.`);
      }
      partExprTemplate = parsed.sql.replace(quote(partCol), `\`_chdf_bf\`.${quote(partCol)}`);
      partParamType = partitionExprOutputType(parsed.fn, partColMeta.rt);
    }

    if (!Array.isArray(opts.partitions) || opts.partitions.length === 0) {
      fail("E-TYPE", "synthesizeBackfill({ partitions }) must be a non-empty array.");
    }
    const clusterName = opts.onCluster !== undefined ? ident(opts.onCluster) : undefined;
    const clusterClause = clusterName ? ` ON CLUSTER ${quote(clusterName)}` : "";
    const settingsClause = formatDdlSettingsClause(opts.settings, "synthesizeBackfill({ settings })");
    const stgDb = opts.stagingDatabase !== undefined ? ident(opts.stagingDatabase) : targetDb;
    const stgPrefix = opts.stagingTablePrefix !== undefined ? ident(opts.stagingTablePrefix) : ident(`${targetTable}_backfill_stg`);

    const compiled = frame.sql();
    if (compiled.unbound.length > 0) {
      fail("E-UNBOUND", `synthesizeBackfill() requires all frame parameters to be bound (unbound: ${compiled.unbound.map((p) => p.name).join(", ")}).`);
    }
    const sourceSql = inlineBakedParams(compiled);
    const selectList = frame.cols.map((c) => `\`_chdf_bf\`.${quote(c.name)}`).join(", ");
    const colList = targetCols.map((c) => quote(c)).join(", ");

    const seenPartIds = new Set<string>();
    const steps: BackfillStep[] = [];

    for (let idx = 0; idx < opts.partitions.length; idx++) {
      const rawSpec = opts.partitions[idx] as BackfillPartitionSpec;
      let partId: string;
      let whereSql: string;
      const stepParams: Record<string, BindValue> = {};

      if (rawSpec !== null && typeof rawSpec === "object" && !isDateValueLike(rawSpec) && !isInstantValueLike(rawSpec)) {
        const spec = given(rawSpec, "synthesizeBackfill partition", "id", "value", "from", "to") as {
          id?: unknown;
          value?: unknown;
          from?: unknown;
          to?: unknown;
        };
        if (typeof spec.id !== "string" || !spec.id.trim()) {
          fail("E-TYPE", `synthesizeBackfill() partition[${idx}].id must be a non-empty string.`);
        }
        partId = spec.id.trim();
        const hasVal = spec.value !== undefined;
        const hasFrom = spec.from !== undefined;
        const hasTo = spec.to !== undefined;
        if (hasVal && (hasFrom || hasTo)) {
          fail("E-TYPE", `synthesizeBackfill() partition ${JSON.stringify(partId)} cannot combine 'value' with 'from'/'to'.`);
        }
        if (!hasVal && !hasFrom && !hasTo) {
          fail("E-TYPE", `synthesizeBackfill() partition ${JSON.stringify(partId)} requires 'value' or at least one of 'from'/'to'.`);
        }
        if (hasVal) {
          const fv = formatPartitionValue(spec.value, partParamType, `partition[${idx}].value`);
          if (parameterized) {
            whereSql = `${partExprTemplate} = {bf_0:${partParamType}}`;
            stepParams["bf_0"] = fv.bindVal;
          } else {
            whereSql = `${partExprTemplate} = ${fv.literalSql}`;
          }
        } else {
          const conds: string[] = [];
          if (hasFrom) {
            const ff = formatPartitionValue(spec.from, partParamType, `partition[${idx}].from`);
            if (parameterized) {
              conds.push(`${partExprTemplate} >= {bf_from:${partParamType}}`);
              stepParams["bf_from"] = ff.bindVal;
            } else {
              conds.push(`${partExprTemplate} >= ${ff.literalSql}`);
            }
          }
          if (hasTo) {
            const ft = formatPartitionValue(spec.to, partParamType, `partition[${idx}].to`);
            if (parameterized) {
              conds.push(`${partExprTemplate} < {bf_to:${partParamType}}`);
              stepParams["bf_to"] = ft.bindVal;
            } else {
              conds.push(`${partExprTemplate} < ${ft.literalSql}`);
            }
          }
          whereSql = conds.join(" AND ");
        }
      } else {
        const fv = formatPartitionValue(rawSpec, partParamType, `partitions[${idx}]`);
        partId = fv.display;
        if (parameterized) {
          whereSql = `${partExprTemplate} = {bf_0:${partParamType}}`;
          stepParams["bf_0"] = fv.bindVal;
        } else {
          whereSql = `${partExprTemplate} = ${fv.literalSql}`;
        }
      }

      if (seenPartIds.has(partId)) {
        fail("E-VALUE", `synthesizeBackfill() contains duplicate partition ${JSON.stringify(partId)}.`);
      }
      seenPartIds.add(partId);

      const frozenParams = Object.freeze(stepParams);
      const settingsSuffix = settingsClause ? `\nSETTINGS ${settingsClause}` : "";
      const statements: ExecStatement[] = [];
      let stepSql: string;

      if (mode === "insert") {
        const insSql = `INSERT INTO ${fqTarget} (${colList})\nSELECT ${selectList}\nFROM (${sourceSql}) AS \`_chdf_bf\`\nWHERE ${whereSql}${settingsSuffix}`;
        statements.push(Object.freeze({ sql: insSql, ...(Object.keys(stepParams).length > 0 ? { params: frozenParams } : {}) }));
        stepSql = `${insSql};`;
      } else {
        const safePartIdSql = formatReplacePartitionId(partId);
        const safeStgSuffix = partId.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 48) || String(idx);
        const stgName = ident(`${stgPrefix}_${safeStgSuffix}`);
        const fqStg = stgDb !== undefined ? `${quote(stgDb)}.${quote(stgName)}` : quote(stgName);
        const dropSql = `DROP TABLE IF EXISTS ${fqStg}${clusterClause}`;
        const createSql = `CREATE TABLE ${fqStg}${clusterClause} AS ${fqTarget}`;
        const insSql = `INSERT INTO ${fqStg} (${colList})\nSELECT ${selectList}\nFROM (${sourceSql}) AS \`_chdf_bf\`\nWHERE ${whereSql}${settingsSuffix}`;
        const replaceSql = `ALTER TABLE ${fqTarget}${clusterClause} REPLACE PARTITION ${safePartIdSql} FROM ${fqStg}`;
        statements.push(
          Object.freeze({ sql: dropSql }),
          Object.freeze({ sql: createSql }),
          Object.freeze({ sql: insSql, ...(Object.keys(stepParams).length > 0 ? { params: frozenParams } : {}) }),
          Object.freeze({ sql: replaceSql }),
          Object.freeze({ sql: dropSql }),
        );
        stepSql = `${dropSql};\n${createSql};\n${insSql};\n${replaceSql};\n${dropSql};`;
      }

      steps.push(Object.freeze({
        index: idx,
        partition: partId,
        sql: stepSql,
        statements: Object.freeze(statements),
        params: frozenParams,
      }));
    }

    const script = [
      `-- Synthesized by chdf synthesizeBackfill (mode: ${mode}, planHash: ${compiled.planHash})`,
      ...steps.map((s) => `-- Partition ${s.index + 1}/${steps.length}: ${s.partition}\n${s.sql}`),
      "",
    ].join("\n\n");

    return Object.freeze({
      planHash: compiled.planHash,
      mode,
      target: Object.freeze({ ...(targetDb !== undefined ? { database: targetDb } : {}), table: targetTable }),
      partitionColumn: partCol,
      steps: Object.freeze(steps),
      script,
    });
  },
);

// ---------------------------------------------------------------------------
// MV Deploy Latency Guard (`checkMvLatencyGuard`) & Virtual Data Environments (`planMvVde`)
// (Wave F6, ADR 0248)
// ---------------------------------------------------------------------------

/** Input accepted by `checkMvLatencyGuard()`: either a synthesized MV result or a raw `viewSelectSql` descriptor. */
export type MvLatencyGuardSpec =
  | MvSynthesisResult
  | {
      readonly viewSelectSql: string;
      readonly targetTable?: string;
      readonly settings?: Readonly<Record<string, string | number | boolean>>;
    };

/** Sample probe accepted by `checkMvLatencyGuard()`: local row array or bounded SQL probe query. */
export type MvLatencyGuardSample =
  | readonly Readonly<Record<string, unknown>>[]
  | { readonly sql: string; readonly params?: readonly BoundParam[] }
  | string;

/** Limits enforced by `checkMvLatencyGuard()`. */
export interface MvLatencyGuardLimits {
  /** Maximum rows permitted during the probe (default `2000`). */
  readonly maxRows?: number;
  /** Maximum probe latency in milliseconds (default `1000`). */
  readonly maxElapsedMs?: number;
  /** ClickHouse `max_threads` setting enforced during the probe (default `2`). */
  readonly maxThreads?: number;
  /** Throw `ChdfError("E-BUDGET")` when violations are detected (default `false`). */
  readonly throwOnViolation?: boolean;
  /** Optional cancellation signal forwarded to the underlying connection. */
  readonly signal?: AbortSignal;
}

/** Structured outcome returned by `checkMvLatencyGuard()`. */
export interface MvLatencyGuardResult {
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly rowsEvaluated: number;
  readonly maxRows: number;
  readonly maxElapsedMs: number;
  readonly maxThreads: number;
  readonly violations: readonly string[];
}

/** Options for SQLMesh-style MV virtual data environments (`planMvVde()`). */
export interface MvVdeOptions extends Omit<MvSynthesisOptions, "tableName" | "viewName"> {
  /** Logical MV environment base name (`mv_<name>__<hash8>`). */
  readonly name: string;
  /** Reader-facing view alias name (defaults to `options.name`). */
  readonly alias?: string;
  /** Optional prior canonical hash (8–64 hex chars) used to synthesize atomic `rollbackSql`. */
  readonly previousHash?: string;
  /** Optional retired canonical hashes (8–64 hex chars) to emit `DROP VIEW/TABLE IF EXISTS` cleanup SQL. */
  readonly retireHashes?: readonly string[];
}

/** Pure offline SQL plan for versioned MV creation, atomic view promotion, rollback, and cleanup. */
export interface MvVdePlan {
  readonly name: string;
  readonly alias: string;
  readonly database: string;
  readonly hash: string;
  readonly hash8: string;
  readonly versionedTable: string;
  readonly versionedView: string;
  readonly versionedReadView: string;
  readonly fqVersionedTable: string;
  readonly fqVersionedView: string;
  readonly fqVersionedReadView: string;
  readonly fqAliasView: string;
  readonly tableDdl: string;
  readonly viewDdl: string;
  readonly readViewDdl: string;
  readonly promoteSql: string;
  readonly rollbackSql: string | undefined;
  readonly cleanupSql: readonly string[];
  readonly statements: readonly string[];
  readonly mv: MvSynthesisResult;
}

const GUARD_SETTING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GUARD_RESERVED_SETTINGS = new Set(["query", "query_id", "database", "user", "password", "readonly"]);
const VDE_HASH_RE = /^[0-9a-f]{8,64}$/i;

function isTransportLike(v: unknown): v is Transport {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as { execute?: unknown }).execute === "function" &&
    typeof (v as { probe?: unknown }).probe === "function"
  );
}

async function readStreamBytes(batches: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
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

function validateGuardSettings(
  raw: Readonly<Record<string, string | number | boolean>> | undefined,
  maxThreads: number,
): readonly (readonly [string, string])[] {
  const map = new Map<string, string>();
  if (raw !== undefined) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      fail("E-TYPE", "checkMvLatencyGuard() mvSpec.settings must be a plain object.");
    }
    for (const [k, v] of Object.entries(raw)) {
      if (!GUARD_SETTING_NAME_RE.test(k) || k.startsWith("param_") || GUARD_RESERVED_SETTINGS.has(k)) {
        fail("E-TYPE", `Invalid or reserved ClickHouse setting ${JSON.stringify(k)} in checkMvLatencyGuard().`);
      }
      if (typeof v === "boolean") {
        map.set(k, v ? "1" : "0");
      } else if (typeof v === "number") {
        if (!Number.isFinite(v)) fail("E-TYPE", `Setting ${JSON.stringify(k)} must be a finite number.`);
        map.set(k, String(v));
      } else if (typeof v === "string") {
        if (/[\0\r\n]/.test(v)) fail("E-TYPE", `Setting ${JSON.stringify(k)} cannot contain control characters.`);
        map.set(k, v);
      } else {
        fail("E-TYPE", `Setting ${JSON.stringify(k)} must be a string, number, or boolean.`);
      }
    }
  }
  // Always enforce the guard's max_threads ceiling (overrides any caller-supplied max_threads).
  map.set("max_threads", String(maxThreads));
  return [...map.entries()].map(([k, v]) => Object.freeze([k, v] as const));
}

function formatGuardSettingSql(name: string, value: string): string {
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return `${name} = ${value}`;
  return `${name} = '${escapeSqlString(value)}'`;
}

/** Skip whitespace, `--` line comments, and nested `/* ... *\/` block comments starting at `pos`. */
function skipSqlTrivia(sql: string, pos: number, what: string): number {
  const n = sql.length;
  let i = pos;
  while (i < n) {
    const ch = sql[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") {
      i++;
      continue;
    }
    if (ch === "-" && i + 1 < n && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && i + 1 < n && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && i + 1 < n && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && i + 1 < n && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth > 0) fail("E-IR", `${what} contains an unclosed block comment.`);
      continue;
    }
    break;
  }
  return i;
}

/** Advance past a single-quoted, backtick-quoted, or double-quoted SQL token starting at `pos`. */
function skipSqlQuoted(sql: string, pos: number, what: string): number {
  const n = sql.length;
  const q = sql[pos]!;
  let i = pos + 1;
  while (i < n) {
    const c = sql[i]!;
    if (c === "\\" && i + 1 < n) {
      i += 2;
    } else if (c === q) {
      i++;
      if (i < n && sql[i] === q) {
        i++;
      } else {
        return i;
      }
    } else {
      i++;
    }
  }
  fail("E-IR", `${what} contains an unclosed quoted literal or identifier.`);
}

function assertSingleSelectSql(sql: string, what: string): string {
  if (typeof sql !== "string" || /\0/.test(sql)) {
    fail("E-TYPE", `${what} must be a non-empty SQL string.`);
  }
  const n = sql.length;
  const firstCode = skipSqlTrivia(sql, 0, what);
  if (firstCode >= n) {
    fail("E-TYPE", `${what} must be a non-empty SQL string.`);
  }
  if (!/^(?:SELECT|WITH)\b/i.test(sql.slice(firstCode))) {
    fail("E-IR", `${what} must be a read-only SELECT or WITH query.`);
  }

  let i = firstCode;
  while (i < n) {
    const ch = sql[i]!;
    if (ch === "'" || ch === "`" || ch === '"') {
      i = skipSqlQuoted(sql, i, what);
      continue;
    }
    if ((ch === "-" && i + 1 < n && sql[i + 1] === "-") || (ch === "/" && i + 1 < n && sql[i + 1] === "*")) {
      i = skipSqlTrivia(sql, i, what);
      continue;
    }
    if (ch === ";") {
      const afterSemi = skipSqlTrivia(sql, i + 1, what);
      if (afterSemi < n) {
        fail("E-IR", `${what} must contain a single read-only statement (found ';').`);
      }
      const trimmed = sql.slice(0, i).trim();
      if (!trimmed) fail("E-TYPE", `${what} must be a non-empty SQL string.`);
      return trimmed;
    }
    i++;
  }
  return sql.trim();
}

function readSqlIdentToken(
  sql: string,
  pos: number,
  what: string,
): { readonly name: string; readonly end: number } | undefined {
  const n = sql.length;
  if (pos >= n) return undefined;
  const ch = sql[pos]!;
  if (ch === "`" || ch === '"') {
    const end = skipSqlQuoted(sql, pos, what);
    const inner = sql.slice(pos + 1, end - 1);
    const unescaped = inner.replace(ch === "`" ? /``/g : /""/g, ch).replace(/\\(.)/g, "$1");
    return { name: unescaped, end };
  }
  if (/[A-Za-z_]/.test(ch)) {
    let end = pos + 1;
    while (end < n && /[A-Za-z0-9_$]/.test(sql[end]!)) end++;
    return { name: sql.slice(pos, end), end };
  }
  return undefined;
}

function findMatchingCloseParen(sql: string, openPos: number, limit: number, what: string): number {
  let depth = 1;
  let i = openPos + 1;
  while (i < limit) {
    const ch = sql[i]!;
    if (ch === "'" || ch === "`" || ch === '"') {
      i = skipSqlQuoted(sql, i, what);
      continue;
    }
    if ((ch === "-" && i + 1 < limit && sql[i + 1] === "-") || (ch === "/" && i + 1 < limit && sql[i + 1] === "*")) {
      i = skipSqlTrivia(sql, i, what);
      continue;
    }
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return fail("E-IR", `${what} contains unbalanced parentheses.`);
}

function isSubqueryOpenParen(sql: string, openPos: number, limit: number, what: string): boolean {
  let p = skipSqlTrivia(sql, openPos + 1, what);
  while (p < limit && sql[p] === "(") {
    p = skipSqlTrivia(sql, p + 1, what);
  }
  return /^(?:SELECT|WITH)\b/i.test(sql.slice(p, limit));
}

interface CteBodySpan {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

function parseLeadingCtes(
  sql: string,
  rangeStart: number,
  rangeEnd: number,
  what: string,
): { readonly ctes: readonly CteBodySpan[]; readonly cteMap: ReadonlyMap<string, CteBodySpan>; readonly selectPos: number } {
  let i = skipSqlTrivia(sql, rangeStart, what);
  if (!/^WITH\b/i.test(sql.slice(i, rangeEnd))) {
    return { ctes: [], cteMap: new Map(), selectPos: i };
  }
  i = skipSqlTrivia(sql, i + 4, what);
  if (/^RECURSIVE\b/i.test(sql.slice(i, rangeEnd))) {
    i = skipSqlTrivia(sql, i + 9, what);
  }

  const ctes: CteBodySpan[] = [];
  const cteMap = new Map<string, CteBodySpan>();

  while (i < rangeEnd) {
    const itemStart = i;
    let scan = i;
    let itemEnd = rangeEnd;
    let hitSelect = false;
    while (scan < rangeEnd) {
      const ch = sql[scan]!;
      if (ch === "'" || ch === "`" || ch === '"') {
        scan = skipSqlQuoted(sql, scan, what);
        continue;
      }
      if ((ch === "-" && scan + 1 < rangeEnd && sql[scan + 1] === "-") || (ch === "/" && scan + 1 < rangeEnd && sql[scan + 1] === "*")) {
        scan = skipSqlTrivia(sql, scan, what);
        continue;
      }
      if (ch === "(") {
        scan = findMatchingCloseParen(sql, scan, rangeEnd, what) + 1;
        continue;
      }
      if (ch === ",") {
        itemEnd = scan;
        break;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const wStart = scan;
        scan++;
        while (scan < rangeEnd && /[A-Za-z0-9_$]/.test(sql[scan]!)) scan++;
        if (sql.slice(wStart, scan).toUpperCase() === "SELECT") {
          itemEnd = wStart;
          hitSelect = true;
          break;
        }
        continue;
      }
      scan++;
    }

    const idTok = readSqlIdentToken(sql, itemStart, what);
    if (idTok && idTok.end <= itemEnd && idTok.name.toUpperCase() !== "SELECT") {
      let cur = skipSqlTrivia(sql, idTok.end, what);
      if (cur < itemEnd && sql[cur] === "(") {
        const afterCols = skipSqlTrivia(sql, findMatchingCloseParen(sql, cur, itemEnd, what) + 1, what);
        if (/^AS\b/i.test(sql.slice(afterCols, itemEnd))) cur = afterCols;
      }
      if (/^AS\b/i.test(sql.slice(cur, itemEnd))) {
        cur = skipSqlTrivia(sql, cur + 2, what);
        if (/^NOT\b/i.test(sql.slice(cur, itemEnd))) cur = skipSqlTrivia(sql, cur + 3, what);
        if (/^MATERIALIZED\b/i.test(sql.slice(cur, itemEnd))) cur = skipSqlTrivia(sql, cur + 12, what);
        if (cur < itemEnd && sql[cur] === "(" && isSubqueryOpenParen(sql, cur, itemEnd, what)) {
          const subClose = findMatchingCloseParen(sql, cur, itemEnd, what);
          const span: CteBodySpan = { name: idTok.name, start: cur + 1, end: subClose };
          ctes.push(span);
          cteMap.set(idTok.name, span);
        }
      }
    }

    if (hitSelect) {
      return { ctes, cteMap, selectPos: itemEnd };
    }
    if (itemEnd < rangeEnd && sql[itemEnd] === ",") {
      i = skipSqlTrivia(sql, itemEnd + 1, what);
      continue;
    }
    return { ctes, cteMap, selectPos: itemEnd };
  }

  return { ctes, cteMap, selectPos: rangeEnd };
}

function readFromTableReference(
  sql: string,
  afterFromPos: number,
  limit: number,
  what: string,
): { readonly database?: string; readonly table: string; readonly start: number; readonly end: number } | "subquery" | "table_function" | undefined {
  const refStart = skipSqlTrivia(sql, afterFromPos, what);
  if (refStart >= limit) return undefined;
  if (sql[refStart] === "(") return "subquery";
  const firstTok = readSqlIdentToken(sql, refStart, what);
  if (!firstTok || firstTok.end > limit) return undefined;
  const afterFirst = skipSqlTrivia(sql, firstTok.end, what);
  if (afterFirst < limit && sql[afterFirst] === ".") {
    const secondStart = skipSqlTrivia(sql, afterFirst + 1, what);
    const secondTok = readSqlIdentToken(sql, secondStart, what);
    if (!secondTok || secondTok.end > limit) return undefined;
    return { database: firstTok.name, table: secondTok.name, start: refStart, end: secondTok.end };
  }
  if (afterFirst < limit && sql[afterFirst] === "(") {
    return "table_function";
  }
  return { table: firstTok.name, start: refStart, end: firstTok.end };
}

function resolvePrimaryFromTarget(
  sql: string,
  rangeStart: number,
  rangeEnd: number,
  inheritedCtes: ReadonlyMap<string, CteBodySpan>,
  visitedCtes: Set<string>,
  what: string,
): { readonly database?: string; readonly table: string; readonly rawSql: string } | undefined {
  const { cteMap, selectPos } = parseLeadingCtes(sql, rangeStart, rangeEnd, what);
  const mergedCtes = new Map(inheritedCtes);
  for (const [k, v] of cteMap) mergedCtes.set(k, v);

  let i = selectPos;
  while (i < rangeEnd) {
    const ch = sql[i]!;
    if (ch === "'" || ch === "`" || ch === '"') {
      i = skipSqlQuoted(sql, i, what);
      continue;
    }
    if ((ch === "-" && i + 1 < rangeEnd && sql[i + 1] === "-") || (ch === "/" && i + 1 < rangeEnd && sql[i + 1] === "*")) {
      i = skipSqlTrivia(sql, i, what);
      continue;
    }
    if (ch === "(") {
      i = findMatchingCloseParen(sql, i, rangeEnd, what) + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < rangeEnd && /[A-Za-z0-9_$]/.test(sql[i]!)) i++;
      if (sql.slice(start, i).toUpperCase() === "FROM") {
        const ref = readFromTableReference(sql, i, rangeEnd, what);
        if (ref === "subquery") {
          const openAt = skipSqlTrivia(sql, i, what);
          const closeAt = findMatchingCloseParen(sql, openAt, rangeEnd, what);
          return resolvePrimaryFromTarget(sql, openAt + 1, closeAt, mergedCtes, visitedCtes, what);
        }
        if (ref === "table_function" || ref === undefined) return undefined;
        if (ref.database === undefined) {
          const cteSpan = mergedCtes.get(ref.table);
          if (cteSpan) {
            if (visitedCtes.has(ref.table)) return undefined;
            visitedCtes.add(ref.table);
            return resolvePrimaryFromTarget(sql, cteSpan.start, cteSpan.end, mergedCtes, visitedCtes, what);
          }
        }
        return {
          ...(ref.database !== undefined ? { database: ref.database } : {}),
          table: ref.table,
          rawSql: sql.slice(ref.start, ref.end),
        };
      }
      continue;
    }
    i++;
  }
  return undefined;
}

/**
 * Quote-, comment-, subquery-, and CTE-aware rewriter that replaces the target source table reference
 * in a `SELECT` query's `FROM` clause with a CTE identifier (`_chdf_mv_sample`) so `checkMvLatencyGuard()`
 * evaluates the MV's actual `selectSql` strictly over `sampleRows` without hitting production tables
 * or rewriting `EXTRACT(... FROM ...)` / `TRIM(... FROM ...)` / secondary lookup subqueries.
 */
function rewriteSourceTableInSelect(
  selectSql: string,
  source: { readonly database: string; readonly table: string } | undefined,
  cteName: string,
): {
  readonly sql: string;
  readonly rewritten: boolean;
  readonly matchedTableSql?: string;
  readonly resolvedSource?: { readonly database?: string; readonly table: string };
} {
  const what = "checkMvLatencyGuard() view SELECT";
  const qCte = quote(cteName);

  let targetDb: string | undefined;
  let targetTable: string;
  let allowUnqualifiedWhenDbSet: boolean;
  if (source !== undefined) {
    targetDb = source.database;
    targetTable = source.table;
    allowUnqualifiedWhenDbSet = true;
  } else {
    const primary = resolvePrimaryFromTarget(selectSql, 0, selectSql.length, new Map(), new Set(), what);
    if (!primary) return { sql: selectSql, rewritten: false };
    targetDb = primary.database;
    targetTable = primary.table;
    allowUnqualifiedWhenDbSet = false;
  }

  const replacements: { readonly start: number; readonly end: number; readonly rawSql: string }[] = [];

  const scanExprParens = (exprStart: number, exprEnd: number, activeCtes: ReadonlySet<string>): void => {
    let i = exprStart;
    while (i < exprEnd) {
      const ch = selectSql[i]!;
      if (ch === "'" || ch === "`" || ch === '"') {
        i = skipSqlQuoted(selectSql, i, what);
        continue;
      }
      if ((ch === "-" && i + 1 < exprEnd && selectSql[i + 1] === "-") || (ch === "/" && i + 1 < exprEnd && selectSql[i + 1] === "*")) {
        i = skipSqlTrivia(selectSql, i, what);
        continue;
      }
      if (ch === "(") {
        const closeAt = findMatchingCloseParen(selectSql, i, exprEnd, what);
        if (isSubqueryOpenParen(selectSql, i, closeAt, what)) {
          scanQueryScope(i + 1, closeAt, activeCtes);
        } else {
          scanExprParens(i + 1, closeAt, activeCtes);
        }
        i = closeAt + 1;
        continue;
      }
      i++;
    }
  };

  const scanQueryScope = (rangeStart: number, rangeEnd: number, inheritedCtes: ReadonlySet<string>): void => {
    const { ctes, selectPos } = parseLeadingCtes(selectSql, rangeStart, rangeEnd, what);
    const activeCtes = new Set(inheritedCtes);
    for (const cte of ctes) {
      scanQueryScope(cte.start, cte.end, activeCtes);
      activeCtes.add(cte.name);
    }

    let i = selectPos;
    while (i < rangeEnd) {
      const ch = selectSql[i]!;
      if (ch === "'" || ch === "`" || ch === '"') {
        i = skipSqlQuoted(selectSql, i, what);
        continue;
      }
      if ((ch === "-" && i + 1 < rangeEnd && selectSql[i + 1] === "-") || (ch === "/" && i + 1 < rangeEnd && selectSql[i + 1] === "*")) {
        i = skipSqlTrivia(selectSql, i, what);
        continue;
      }
      if (ch === "(") {
        const closeAt = findMatchingCloseParen(selectSql, i, rangeEnd, what);
        if (isSubqueryOpenParen(selectSql, i, closeAt, what)) {
          scanQueryScope(i + 1, closeAt, activeCtes);
        } else {
          scanExprParens(i + 1, closeAt, activeCtes);
        }
        i = closeAt + 1;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const start = i;
        i++;
        while (i < rangeEnd && /[A-Za-z0-9_$]/.test(selectSql[i]!)) i++;
        if (selectSql.slice(start, i).toUpperCase() === "FROM") {
          const ref = readFromTableReference(selectSql, i, rangeEnd, what);
          if (ref && ref !== "subquery" && ref !== "table_function") {
            const isCteRef = ref.database === undefined && activeCtes.has(ref.table);
            if (!isCteRef) {
              const isMatch =
                targetDb !== undefined
                  ? (ref.database === targetDb && ref.table === targetTable) ||
                    (allowUnqualifiedWhenDbSet && ref.database === undefined && ref.table === targetTable)
                  : ref.database === undefined && ref.table === targetTable;
              if (isMatch) {
                replacements.push({
                  start: ref.start,
                  end: ref.end,
                  rawSql: selectSql.slice(ref.start, ref.end),
                });
                i = ref.end;
                continue;
              }
            }
          }
        }
        continue;
      }
      i++;
    }
  };

  scanQueryScope(0, selectSql.length, new Set());
  if (replacements.length === 0) {
    return { sql: selectSql, rewritten: false };
  }

  replacements.sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const rep of replacements) {
    out += selectSql.slice(cursor, rep.start) + qCte;
    cursor = rep.end;
  }
  out += selectSql.slice(cursor);

  return {
    sql: out,
    rewritten: true,
    matchedTableSql: replacements[0]!.rawSql,
    resolvedSource: {
      ...(targetDb !== undefined ? { database: targetDb } : {}),
      table: targetTable,
    },
  };
}

let guardUtf8Enc: TextEncoder | undefined;
let guardStrictUtf8Dec: TextDecoder | undefined;
const getGuardUtf8Enc = (): TextEncoder => (guardUtf8Enc ??= new TextEncoder());
const getGuardStrictUtf8Dec = (): TextDecoder =>
  (guardStrictUtf8Dec ??= new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }));

function guardBytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function canWrapInClickHouseNullable(d: ChDtype): boolean {
  return (
    d.kind !== "nullable" &&
    d.kind !== "lowCardinality" &&
    d.kind !== "array" &&
    d.kind !== "map" &&
    d.kind !== "tuple" &&
    d.kind !== "geo" &&
    d.kind !== "json"
  );
}

function isNullableClickHouseType(typeStr: string): boolean {
  let cur = parseDtype(typeStr);
  while (cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") {
    cur = cur.inner;
  }
  return cur.kind === "nullable";
}

function sanitizeJsonEachRowColType(rawType: string): string {
  const clean = typeText(rawType);
  const parsed = parseDtype(clean);
  if (parsed.kind === "simpleAggregateFunction") {
    return typeText(formatDtype(parsed.inner));
  }
  return clean;
}

function inferSampleColumnType(values: readonly unknown[], allowNullable = true): string {
  const nonNull: unknown[] = [];
  let hasNull = false;
  for (const v of values) {
    if (v === null || v === undefined) {
      hasNull = true;
    } else {
      nonNull.push(v);
    }
  }
  if (nonNull.length === 0) {
    return allowNullable ? "Nullable(String)" : "String";
  }

  let baseType = "String";

  if (nonNull.every((v) => typeof v === "boolean")) {
    baseType = "Bool";
  } else if (nonNull.every(isDecimalValue)) {
    let maxScale = 0;
    let maxDigits = 1;
    for (const d of nonNull as readonly { readonly unscaled: bigint; readonly scale: number }[]) {
      if (d.scale > maxScale) maxScale = d.scale;
      const absStr = (d.unscaled < 0n ? -d.unscaled : d.unscaled).toString();
      const digits = Math.max(absStr.length, d.scale + 1);
      if (digits > maxDigits) maxDigits = digits;
    }
    baseType = maxDigits > 38 ? `Decimal(76, ${maxScale})` : `Decimal(38, ${maxScale})`;
  } else if (nonNull.every(isInstantValue)) {
    let maxPrec = 0;
    let tz: string | undefined;
    for (const inst of nonNull as readonly { readonly precision: number; readonly tz?: string }[]) {
      if (inst.precision > maxPrec) maxPrec = inst.precision;
      if (tz === undefined && typeof inst.tz === "string" && inst.tz.length > 0) tz = inst.tz;
    }
    baseType = tz ? `DateTime64(${maxPrec}, '${escapeSqlString(tz)}')` : `DateTime64(${maxPrec})`;
  } else if (nonNull.every((v) => v instanceof Date)) {
    baseType = "DateTime64(3, 'UTC')";
  } else if (nonNull.every(isDateValue)) {
    const needsWide = (nonNull as readonly { readonly days: number }[]).some((d) => d.days < 0 || d.days > 65535);
    baseType = needsWide ? "Date32" : "Date";
  } else if (nonNull.every((v) => typeof v === "bigint")) {
    const bigs = nonNull as readonly bigint[];
    const hasNeg = bigs.some((b) => b < 0n);
    const maxI64 = (1n << 63n) - 1n;
    const minI64 = -(1n << 63n);
    const maxU64 = (1n << 64n) - 1n;
    const maxI128 = (1n << 127n) - 1n;
    const minI128 = -(1n << 127n);
    const maxU128 = (1n << 128n) - 1n;
    if (hasNeg) {
      if (bigs.some((b) => b < minI128 || b > maxI128)) baseType = "Int256";
      else if (bigs.some((b) => b < minI64 || b > maxI64)) baseType = "Int128";
      else baseType = "Int64";
    } else {
      if (bigs.some((b) => b > maxU128)) baseType = "UInt256";
      else if (bigs.some((b) => b > maxU64)) baseType = "UInt128";
      else if (bigs.some((b) => b > maxI64)) baseType = "UInt64";
      else baseType = "Int64";
    }
  } else if (nonNull.every((v) => typeof v === "number" || typeof v === "bigint")) {
    const allSafeInts = nonNull.every(
      (v) => typeof v === "bigint" || (typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0)),
    );
    baseType = allSafeInts && nonNull.every((v) => typeof v === "number") ? "Int64" : "Float64";
  } else if (nonNull.every((v) => v instanceof Uint8Array)) {
    baseType = "String";
  } else if (nonNull.every((v) => Array.isArray(v))) {
    const allElements: unknown[] = [];
    for (const arr of nonNull as readonly (readonly unknown[])[]) {
      for (const el of arr) allElements.push(el);
    }
    // Empty arrays `[]` default to `Array(String)` so ClickHouse never infers `Array(Nullable(Nothing))`.
    const itemType = allElements.length === 0 ? "String" : inferSampleColumnType(allElements, true);
    return `Array(${itemType})`;
  } else if (nonNull.every((v) => v instanceof Map)) {
    const allKeys: unknown[] = [];
    const allVals: unknown[] = [];
    for (const m of nonNull as readonly ReadonlyMap<unknown, unknown>[]) {
      for (const [mk, mv] of m.entries()) {
        allKeys.push(mk);
        allVals.push(mv);
      }
    }
    if (allKeys.length === 0) return "Map(String, String)";
    return `Map(${inferSampleColumnType(allKeys, false)}, ${inferSampleColumnType(allVals, true)})`;
  }

  const cleanBase = typeText(baseType);
  if (allowNullable && hasNull && canWrapInClickHouseNullable(parseDtype(cleanBase))) {
    return `Nullable(${cleanBase})`;
  }
  return cleanBase;
}

function unwrapSampleCellValue(value: unknown, rowIndex: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (value === Infinity) return "Infinity";
    if (value === -Infinity) return "-Infinity";
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (isDecimalValue(value)) {
    return formatDecimal(value.unscaled, value.scale);
  }
  if (isDateValue(value)) {
    return civilDate(BigInt(value.days)).text;
  }
  if (isInstantValue(value)) {
    return `${instantWire(value.ticks, value.precision).replace(" ", "T")}Z`;
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      fail("E-TYPE", `checkMvLatencyGuard() sampleRows[${rowIndex}] contains an invalid Date.`);
    }
    return value.toISOString();
  }
  if (value instanceof Uint8Array) {
    return isValidUtf8(value) ? getGuardStrictUtf8Dec().decode(value) : guardBytesToHex(value);
  }
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [mk, mv] of value.entries()) {
      const k = String(unwrapSampleCellValue(mk, rowIndex));
      Object.defineProperty(out, k, {
        value: unwrapSampleCellValue(mv, rowIndex),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((el) => unwrapSampleCellValue(el, rowIndex));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      Object.defineProperty(out, k, {
        value: unwrapSampleCellValue(v, rowIndex),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  }
  return fail("E-TYPE", `checkMvLatencyGuard() sampleRows[${rowIndex}] could not be serialized as JSON.`);
}

function validateSampleRowObjects(rows: readonly Readonly<Record<string, unknown>>[]): readonly string[] {
  const keys: string[] = [];
  const seenKeys = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      fail("E-TYPE", `checkMvLatencyGuard() sampleRows[${i}] must be a plain object.`);
    }
    for (const k of Object.keys(row)) {
      if (FORBIDDEN_SETTING_KEYS.has(k)) {
        fail("E-TYPE", `checkMvLatencyGuard() sampleRows[${i}] contains forbidden key ${JSON.stringify(k)}.`);
      }
      if (!seenKeys.has(k)) {
        ident(k);
        seenKeys.add(k);
        keys.push(k);
      }
      unwrapSampleCellValue(row[k], i);
    }
  }
  return keys;
}

async function describeGuardSourceColumns(
  transport: Transport,
  matchedTableSql: string,
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, string>> {
  const sql = `DESCRIBE TABLE ${matchedTableSql}`;
  const wireSql = `${sql}\nFORMAT RowBinaryWithNamesAndTypes`;
  const resp = await transport.execute({
    queryId: randomQueryId("chdf-mv-desc"),
    small: true,
    ...(signal ? { signal } : {}),
    query: {
      sql,
      wireSql,
      params: [],
      unbound: [],
      schema: [],
      codec: "row_binary",
      settings: [],
      planHash: "mvGuardDescribe",
      compilerVersion: COMPILER_VERSION,
      irVersion: IR_VERSION,
      opaque: [],
      map: [],
      relative: [],
      checks: [],
      ledger: { laws: [], entries: [] },
      format: () => sql,
    } as never,
  });
  const decoded = decodeRowBinaryRaw(await readStreamBytes(resp.batches));
  const nameCol = decoded.columns.find((c) => c.info.name === "name");
  const typeCol = decoded.columns.find((c) => c.info.name === "type");
  const out = new Map<string, string>();
  if (nameCol && typeCol) {
    for (let r = 0; r < decoded.rows; r++) {
      const n = nameCol.readValue(r);
      const ty = typeCol.readValue(r);
      if (typeof n === "string" && typeof ty === "string" && n.length > 0 && ty.length > 0) {
        out.set(n, ty);
      }
    }
  }
  return out;
}

async function buildTypedSampleCteSql(
  conn: unknown,
  mvSpec: MvLatencyGuardSpec,
  mvSource: { readonly database: string; readonly table: string } | undefined,
  rewrittenSelect: {
    readonly matchedTableSql?: string;
    readonly resolvedSource?: { readonly database?: string; readonly table: string };
  },
  rows: readonly Readonly<Record<string, unknown>>[],
  signal?: AbortSignal,
): Promise<string> {
  const sampleKeys = validateSampleRowObjects(rows);
  const knownColTypes = new Map<string, string>();

  const fromWeakMap = MV_SOURCE_SCHEMA.get(mvSpec as MvSynthesisResult);
  if (fromWeakMap) {
    for (const [cn, ct] of fromWeakMap) knownColTypes.set(cn, ct);
  }

  const targetRef = mvSource ?? rewrittenSelect.resolvedSource;
  if (targetRef && conn !== null && typeof conn === "object") {
    const snap = connectionSnapshot(conn as Connection);
    if (snap) {
      const candidates = snap.tables.filter((tb) =>
        targetRef.database !== undefined
          ? tb.database === targetRef.database && tb.table === targetRef.table
          : tb.table === targetRef.table,
      );
      const matchedTbl =
        candidates.find((tb) => tb.database === (targetRef.database ?? "default")) ?? candidates[0];
      if (matchedTbl) {
        for (const col of matchedTbl.columns) {
          if (!knownColTypes.has(col.name)) knownColTypes.set(col.name, col.typeText);
        }
      }
    }
  }

  if (
    rewrittenSelect.matchedTableSql &&
    (knownColTypes.size === 0 || sampleKeys.some((k) => !knownColTypes.has(k))) &&
    conn !== null &&
    typeof conn === "object"
  ) {
    const transport = isTransportLike(conn) ? conn : connectionTransport(conn);
    if (transport && transport.kind !== "mock") {
      try {
        const described = await describeGuardSourceColumns(transport, rewrittenSelect.matchedTableSql, signal);
        for (const [cn, ct] of described) {
          if (!knownColTypes.has(cn)) knownColTypes.set(cn, ct);
        }
      } catch {
        // Non-existent or inaccessible table: fall back cleanly to inferred sample column types.
      }
    }
  }

  const allCols: string[] = [];
  const seenCols = new Set<string>();
  for (const cn of knownColTypes.keys()) {
    ident(cn);
    seenCols.add(cn);
    allCols.push(cn);
  }
  for (const cn of sampleKeys) {
    if (!seenCols.has(cn)) {
      seenCols.add(cn);
      allCols.push(cn);
    }
  }
  if (allCols.length === 0) {
    allCols.push("_chdf_empty_col");
    knownColTypes.set("_chdf_empty_col", "Nullable(UInt8)");
  }

  const resolvedTypes = new Map<string, string>();
  const hexCols = new Map<string, "scalar" | "array">();
  for (const col of allCols) {
    const colValues = rows.map((r) => r[col]);
    const targetType = knownColTypes.has(col)
      ? sanitizeJsonEachRowColType(knownColTypes.get(col)!)
      : inferSampleColumnType(colValues, true);
    resolvedTypes.set(col, targetType);

    if (colValues.some((v) => v instanceof Uint8Array && !isValidUtf8(v))) {
      hexCols.set(col, "scalar");
    } else if (
      colValues.some(
        (v) => Array.isArray(v) && v.some((el) => el instanceof Uint8Array && !isValidUtf8(el)),
      )
    ) {
      hexCols.set(col, "array");
    }
  }

  const structureSql = allCols
    .map((col) => {
      const targetType = resolvedTypes.get(col)!;
      const hexKind = hexCols.get(col);
      if (hexKind === "scalar") {
        return `${quote(col)} ${isNullableClickHouseType(targetType) ? "Nullable(String)" : "String"}`;
      }
      if (hexKind === "array") {
        return `${quote(col)} Array(String)`;
      }
      return `${quote(col)} ${targetType}`;
    })
    .join(", ");

  const lines: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const serialized: Record<string, unknown> = {};
    for (const k of Object.keys(row)) {
      const v = row[k];
      if (v === undefined) continue;
      const hexKind = hexCols.get(k);
      let cell: unknown;
      if (hexKind === "scalar") {
        if (v === null) cell = null;
        else if (v instanceof Uint8Array) cell = guardBytesToHex(v);
        else if (typeof v === "string") cell = guardBytesToHex(getGuardUtf8Enc().encode(v));
        else fail("E-TYPE", `checkMvLatencyGuard() sampleRows[${i}].${k} expected Uint8Array, string, or null.`);
      } else if (hexKind === "array") {
        if (!Array.isArray(v)) fail("E-TYPE", `checkMvLatencyGuard() sampleRows[${i}].${k} expected an array.`);
        cell = v.map((el) => {
          if (el instanceof Uint8Array) return guardBytesToHex(el);
          if (typeof el === "string") return guardBytesToHex(getGuardUtf8Enc().encode(el));
          return fail("E-TYPE", `checkMvLatencyGuard() sampleRows[${i}].${k} element expected Uint8Array or string.`);
        });
      } else {
        cell = unwrapSampleCellValue(v, i);
      }
      Object.defineProperty(serialized, k, {
        value: cell,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    const line = JSON.stringify(serialized);
    if (line === undefined) {
      fail("E-TYPE", `checkMvLatencyGuard() sampleRows[${i}] could not be serialized as JSON.`);
    }
    lines.push(line);
  }
  const ndjson = lines.join("\n");

  const selectProjection =
    hexCols.size === 0
      ? "*"
      : allCols
          .map((col) => {
            const targetType = resolvedTypes.get(col)!;
            const hexKind = hexCols.get(col);
            if (hexKind === "scalar") {
              return `CAST(unhex(${quote(col)}) AS ${targetType}) AS ${quote(col)}`;
            }
            if (hexKind === "array") {
              const parsed = parseDtype(targetType);
              const itemType = parsed.kind === "array" ? typeText(formatDtype(parsed.item)) : "String";
              return `arrayMap(_chdf_b -> CAST(unhex(_chdf_b) AS ${itemType}), ${quote(col)}) AS ${quote(col)}`;
            }
            return quote(col);
          })
          .join(", ");

  return `SELECT ${selectProjection} FROM format(JSONEachRow, '${escapeSqlString(structureSql)}', '${escapeSqlString(ndjson)}')`;
}

function validateQualifiedName(raw: string, what: string): string {
  const trimmed = raw.trim();
  const dot = trimmed.indexOf(".");
  if (dot < 0) return quote(ident(trimmed));
  if (dot === 0 || dot === trimmed.length - 1 || trimmed.indexOf(".", dot + 1) >= 0) {
    fail("E-NAME", `${what} ${JSON.stringify(raw)} must be "table" or "database.table".`);
  }
  return `${quote(ident(trimmed.slice(0, dot)))}.${quote(ident(trimmed.slice(dot + 1)))}`;
}

function extractSelectFromViewDdl(viewDdl: string): string {
  const m = /\bAS\s+((?:WITH|SELECT)\b[\s\S]*)$/i.exec(viewDdl);
  if (!m) fail("E-IR", "Could not extract SELECT query from MvSynthesisResult.viewDdl.");
  const rawBody = m[1]!.replace(/\s+SETTINGS\s+materialized_views_populate_atomically\s*=\s*1\s*;?\s*$/i, "");
  return assertSingleSelectSql(rawBody, "checkMvLatencyGuard() viewDdl SELECT");
}

function inlineGuardParams(sql: string, params: readonly BoundParam[] | undefined): string {
  return inlineSqlParams(sql, params);
}

async function runGuardQueryRows(
  conn: unknown,
  sql: string,
  settings: readonly (readonly [string, string])[],
  params: readonly BoundParam[],
  signal?: AbortSignal,
): Promise<number> {
  if (conn === null || typeof conn !== "object") {
    fail("E-CAPABILITY", "checkMvLatencyGuard() requires a live Connection, LocalConnection, Transport, or queryable session.");
  }
  const transport = isTransportLike(conn) ? conn : connectionTransport(conn);
  if (transport) {
    const wireSql = `${sql}\nFORMAT RowBinaryWithNamesAndTypes`;
    const resp = await transport.execute({
      queryId: randomQueryId("chdf-mv-guard"),
      small: true,
      ...(signal ? { signal } : {}),
      query: {
        sql,
        wireSql,
        params,
        unbound: [],
        schema: [],
        codec: "row_binary",
        settings,
        planHash: "mvGuard",
        compilerVersion: COMPILER_VERSION,
        irVersion: IR_VERSION,
        opaque: [],
        map: [],
        relative: [],
        checks: [],
        ledger: { laws: [], entries: [] },
        format: () => sql,
      } as never,
    });
    const decoded = decodeRowBinaryRaw(await readStreamBytes(resp.batches));
    return decoded.rows;
  }
  const obj = conn as {
    queryAsync?(sql: string, opts?: { readonly format?: string; readonly signal?: AbortSignal }): Promise<unknown>;
    query?(sql: string, format?: string): unknown;
  };
  const finalSql = inlineGuardParams(sql, params);
  if (typeof obj.queryAsync === "function") {
    const res = await obj.queryAsync(finalSql, signal ? { format: "JSON", signal } : { format: "JSON" });
    if (typeof res === "string") {
      const parsed = JSON.parse(res) as { data?: unknown[]; rows?: number };
      return Array.isArray(parsed.data) ? parsed.data.length : Number(parsed.rows ?? 0);
    }
    if (res && typeof res === "object" && "data" in res && Array.isArray((res as { data: unknown[] }).data)) {
      return (res as { data: unknown[] }).data.length;
    }
    if (Array.isArray(res)) return res.length;
    return 0;
  }
  if (typeof obj.query === "function") {
    const res = await obj.query(finalSql, "JSON");
    if (typeof res === "string") {
      const parsed = JSON.parse(res) as { data?: unknown[]; rows?: number };
      return Array.isArray(parsed.data) ? parsed.data.length : Number(parsed.rows ?? 0);
    }
    if (Array.isArray(res)) return res.length;
    return 0;
  }
  return fail("E-CAPABILITY", "checkMvLatencyGuard() requires a live Connection, LocalConnection, Transport, or queryable session.");
}

/**
 * Run a non-destructive read-only deploy latency probe against a ClickHouse connection before
 * installing a materialized view (ADR 0248). Enforces `max_threads` (default `2`), `maxRows`
 * (default `2000`), and `maxElapsedMs` (default `1000`). Throws only when `throwOnViolation: true`.
 */
export async function checkMvLatencyGuard(
  conn: unknown,
  mvSpec: MvLatencyGuardSpec,
  sampleRows: MvLatencyGuardSample,
  limits?: MvLatencyGuardLimits,
): Promise<MvLatencyGuardResult> {
  if (!mvSpec || typeof mvSpec !== "object" || Array.isArray(mvSpec)) {
    fail("E-TYPE", "checkMvLatencyGuard() requires an MvSynthesisResult or { viewSelectSql } object.");
  }
  const lim = limits === undefined ? {} : (given(limits, "checkMvLatencyGuard limits", "maxRows", "maxElapsedMs", "maxThreads", "throwOnViolation", "signal") as MvLatencyGuardLimits);
  const maxRows = lim.maxRows ?? 2000;
  const maxElapsedMs = lim.maxElapsedMs ?? 1000;
  const maxThreads = lim.maxThreads ?? 2;
  const throwOnViolation = lim.throwOnViolation === true;
  if (!Number.isSafeInteger(maxRows) || maxRows < 1) {
    fail("E-TYPE", `checkMvLatencyGuard({ maxRows }) must be a positive integer, got ${String(maxRows)}.`);
  }
  if (typeof maxElapsedMs !== "number" || !Number.isFinite(maxElapsedMs) || maxElapsedMs <= 0) {
    fail("E-TYPE", `checkMvLatencyGuard({ maxElapsedMs }) must be a positive finite number, got ${String(maxElapsedMs)}.`);
  }
  if (!Number.isSafeInteger(maxThreads) || maxThreads < 1) {
    fail("E-TYPE", `checkMvLatencyGuard({ maxThreads }) must be a positive integer, got ${String(maxThreads)}.`);
  }

  let selectSql: string;
  let mvSource: { readonly database: string; readonly table: string } | undefined;
  let rawSettings: Readonly<Record<string, string | number | boolean>> | undefined;
  if ("viewDdl" in mvSpec && typeof mvSpec.viewDdl === "string") {
    selectSql = extractSelectFromViewDdl(mvSpec.viewDdl);
    if ("source" in mvSpec && mvSpec.source && typeof mvSpec.source.database === "string" && typeof mvSpec.source.table === "string") {
      mvSource = mvSpec.source;
    }
  } else if ("viewSelectSql" in mvSpec && typeof mvSpec.viewSelectSql === "string") {
    selectSql = assertSingleSelectSql(mvSpec.viewSelectSql, "checkMvLatencyGuard() mvSpec.viewSelectSql");
    if (mvSpec.targetTable !== undefined) {
      validateQualifiedName(mvSpec.targetTable, "checkMvLatencyGuard() mvSpec.targetTable");
    }
    rawSettings = mvSpec.settings;
  } else {
    return fail("E-TYPE", "checkMvLatencyGuard() mvSpec must be an MvSynthesisResult or { viewSelectSql }.");
  }

  const settingsPairs = validateGuardSettings(rawSettings, maxThreads);
  const settingsClause = settingsPairs.map(([k, v]) => formatGuardSettingSql(k, v)).join(", ");
  const violations: string[] = [];
  const sampleCteName = "_chdf_mv_sample";
  const rewrittenSelect = rewriteSourceTableInSelect(selectSql, mvSource, sampleCteName);

  let probeSql: string;
  let probeParams: readonly BoundParam[] = [];
  let localRowCount: number | undefined;
  if (Array.isArray(sampleRows)) {
    localRowCount = sampleRows.length;
    if (localRowCount > maxRows) {
      violations.push(`Sample row count ${localRowCount} exceeds maxRows (${maxRows}).`);
    }
    const probeLimit = Math.max(0, Math.min(localRowCount, maxRows + 1));
    if (localRowCount === 0) {
      if (rewrittenSelect.rewritten && rewrittenSelect.matchedTableSql) {
        probeSql = `WITH ${quote(sampleCteName)} AS (SELECT * FROM ${rewrittenSelect.matchedTableSql} WHERE 0)\nSELECT toUInt8(1) AS \`_chdf_ok\` FROM (${rewrittenSelect.sql}) AS \`_chdf_mv_guard\` LIMIT 0\nSETTINGS ${settingsClause}`;
      } else {
        probeSql = `SELECT toUInt8(1) AS \`_chdf_ok\` FROM (${selectSql}) AS \`_chdf_mv_guard\` LIMIT 0\nSETTINGS ${settingsClause}`;
      }
    } else if (rewrittenSelect.rewritten) {
      const boundedSample = sampleRows.slice(0, maxRows + 1);
      const sampleCteSql = await buildTypedSampleCteSql(conn, mvSpec, mvSource, rewrittenSelect, boundedSample, lim.signal);
      probeSql = `WITH ${quote(sampleCteName)} AS (${sampleCteSql})\nSELECT toUInt8(1) AS \`_chdf_ok\` FROM (${rewrittenSelect.sql}) AS \`_chdf_mv_guard\` LIMIT ${maxRows + 1}\nSETTINGS ${settingsClause}`;
    } else {
      // Validate row objects even when viewSelectSql has no FROM table (e.g. `SELECT 1 AS a`).
      validateSampleRowObjects(sampleRows.slice(0, maxRows + 1));
      probeSql = `SELECT toUInt8(1) AS \`_chdf_ok\` FROM (${selectSql}) AS \`_chdf_mv_guard\` LIMIT ${probeLimit}\nSETTINGS ${settingsClause}`;
    }
  } else if (typeof sampleRows === "string") {
    const cleanProbe = assertSingleSelectSql(sampleRows, "checkMvLatencyGuard() sampleRows SQL");
    const bodySql = rewrittenSelect.rewritten ? rewrittenSelect.sql : selectSql;
    probeSql = `WITH ${quote(sampleCteName)} AS (${cleanProbe})\nSELECT toUInt8(1) AS \`_chdf_ok\` FROM (${bodySql}) AS \`_chdf_mv_guard\` LIMIT ${maxRows + 1}\nSETTINGS ${settingsClause}`;
  } else if (sampleRows && typeof sampleRows === "object" && "sql" in sampleRows && typeof sampleRows.sql === "string") {
    const cleanProbe = assertSingleSelectSql(sampleRows.sql, "checkMvLatencyGuard() sampleRows.sql");
    probeParams = sampleRows.params ?? [];
    const bodySql = rewrittenSelect.rewritten ? rewrittenSelect.sql : selectSql;
    probeSql = `WITH ${quote(sampleCteName)} AS (${cleanProbe})\nSELECT toUInt8(1) AS \`_chdf_ok\` FROM (${bodySql}) AS \`_chdf_mv_guard\` LIMIT ${maxRows + 1}\nSETTINGS ${settingsClause}`;
  } else {
    return fail("E-TYPE", "checkMvLatencyGuard() sampleRows must be an array of rows, a SELECT SQL string, or { sql, params? }.");
  }

  const nowMs = (): number => (typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now());
  const start = nowMs();
  const returnedRows = await runGuardQueryRows(conn, probeSql, settingsPairs, probeParams, lim.signal);
  const elapsedMs = Math.max(0, Math.round((nowMs() - start) * 100) / 100);
  const rowsEvaluated = localRowCount !== undefined ? Math.max(localRowCount, returnedRows) : returnedRows;

  if (localRowCount === undefined && rowsEvaluated > maxRows) {
    violations.push(`Rows evaluated ${rowsEvaluated} exceeds maxRows (${maxRows}).`);
  } else if (localRowCount !== undefined && localRowCount <= maxRows && returnedRows > maxRows) {
    violations.push(`MV output row count ${returnedRows} exceeds maxRows (${maxRows}).`);
  }
  if (elapsedMs > maxElapsedMs) {
    violations.push(`Elapsed latency ${elapsedMs}ms exceeds maxElapsedMs (${maxElapsedMs}ms).`);
  }

  const result: MvLatencyGuardResult = Object.freeze({
    ok: violations.length === 0,
    elapsedMs,
    rowsEvaluated,
    maxRows,
    maxElapsedMs,
    maxThreads,
    violations: Object.freeze(violations),
  });

  if (throwOnViolation && !result.ok) {
    fail("E-BUDGET", `MV deploy latency guard failed: ${violations.join(" ")}`, {
      suggestion: "Reduce view scan complexity, add a selective partition/filter key, or adjust guard limits.",
    });
  }
  return result;
}

function normalizeVdeHash8(raw: string, label: string): string {
  if (typeof raw !== "string" || !VDE_HASH_RE.test(raw.trim())) {
    fail("E-TYPE", `planMvVde() ${label} must be an 8–64 character lowercase/uppercase hex hash, got ${JSON.stringify(raw)}.`);
  }
  return raw.trim().slice(0, 8).toLowerCase();
}

/**
 * Synthesize a SQLMesh-style virtual data environment plan for a ClickHouse materialized view
 * (`mv_<name>__<hash8>` versioned target table, MV, and schema-independent read view, atomic
 * `CREATE OR REPLACE VIEW <alias>` promotion, optional `rollbackSql` targeting `previousHash`'s
 * versioned read view, and optional `DROP` cleanup statements; L10, ADR 0248).
 */
export const planMvVde: (mvFrame: AnyFrame, options: MvVdeOptions) => MvVdePlan = /* @__PURE__ */ takes(
  "planMvVde",
  "2 name alias previousHash retireHashes mode refresh database partitionBy orderBy catalog onCluster populateAtomically",
  (rawFrame: AnyFrame, options: MvVdeOptions): MvVdePlan => {
    if (!isFrame(rawFrame)) fail("E-TYPE", "planMvVde() requires a chdf Frame.");
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      fail("E-TYPE", "planMvVde() requires an options object with { name }.");
    }
    const baseName = ident(options.name);
    const aliasName = ident(options.alias ?? options.name);
    const compiled = (rawFrame as Fr).sql();
    const hash = compiled.planHash;
    const hash8 = normalizeVdeHash8(hash, "planHash");

    const versionedView = ident(`mv_${baseName}__${hash8}`);
    const versionedTable = ident(`mv_${baseName}__${hash8}_target`);
    const versionedReadView = ident(`mv_${baseName}__${hash8}_read`);

    const mvOpts: MvSynthesisOptions = {
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.refresh !== undefined ? { refresh: options.refresh } : {}),
      ...(options.database !== undefined ? { database: options.database } : {}),
      ...(options.partitionBy !== undefined ? { partitionBy: options.partitionBy } : {}),
      ...(options.orderBy !== undefined ? { orderBy: options.orderBy } : {}),
      ...(options.catalog !== undefined ? { catalog: options.catalog } : {}),
      ...(options.onCluster !== undefined ? { onCluster: options.onCluster } : {}),
      ...(options.populateAtomically !== undefined ? { populateAtomically: options.populateAtomically } : {}),
      tableName: versionedTable,
      viewName: versionedView,
    };
    const mv = synthesizeMv(rawFrame, mvOpts);

    const db = mv.target.database;
    const clusterClause = options.onCluster !== undefined ? ` ON CLUSTER ${quote(ident(options.onCluster))}` : "";
    const fqDb = quote(db);
    const fqVersionedTable = `${fqDb}.${quote(versionedTable)}`;
    const fqVersionedView = `${fqDb}.${quote(versionedView)}`;
    const fqVersionedReadView = `${fqDb}.${quote(versionedReadView)}`;
    const fqAliasView = `${fqDb}.${quote(aliasName)}`;
    const readSqlClean = mv.rollupReadSql.replace(/;\s*$/, "");

    const readViewDdl = `CREATE OR REPLACE VIEW ${fqVersionedReadView}${clusterClause} AS\n${readSqlClean}`;
    const promoteSql = `CREATE OR REPLACE VIEW ${fqAliasView}${clusterClause} AS\nSELECT * FROM ${fqVersionedReadView}`;

    let rollbackSql: string | undefined;
    if (options.previousHash !== undefined) {
      const prevHash8 = normalizeVdeHash8(options.previousHash, "previousHash");
      if (prevHash8 === hash8) {
        fail("E-IR", `planMvVde({ previousHash }) cannot match the active version hash ${hash8}.`);
      }
      const prevReadView = ident(`mv_${baseName}__${prevHash8}_read`);
      const fqPrevReadView = `${fqDb}.${quote(prevReadView)}`;
      rollbackSql = `CREATE OR REPLACE VIEW ${fqAliasView}${clusterClause} AS\nSELECT * FROM ${fqPrevReadView}`;
    }

    const cleanupSql: string[] = [];
    if (options.retireHashes !== undefined) {
      if (!Array.isArray(options.retireHashes)) {
        fail("E-TYPE", "planMvVde({ retireHashes }) must be an array of hex hashes.");
      }
      const seenRetired = new Set<string>();
      for (const rawRetired of options.retireHashes) {
        const r8 = normalizeVdeHash8(rawRetired, "retireHashes[]");
        if (r8 === hash8) {
          fail("E-IR", `planMvVde({ retireHashes }) cannot retire active version hash ${hash8}.`);
        }
        if (seenRetired.has(r8)) continue;
        seenRetired.add(r8);
        const oldReadView = `${fqDb}.${quote(ident(`mv_${baseName}__${r8}_read`))}`;
        const oldView = `${fqDb}.${quote(ident(`mv_${baseName}__${r8}`))}`;
        const oldTable = `${fqDb}.${quote(ident(`mv_${baseName}__${r8}_target`))}`;
        cleanupSql.push(`DROP VIEW IF EXISTS ${oldReadView}${clusterClause}`);
        cleanupSql.push(`DROP VIEW IF EXISTS ${oldView}${clusterClause}`);
        cleanupSql.push(`DROP TABLE IF EXISTS ${oldTable}${clusterClause}`);
      }
    }

    const tableDdl = mv.tableDdl.replace(/;\s*$/, "");
    const viewDdl = mv.viewDdl.replace(/;\s*$/, "");
    return Object.freeze({
      name: baseName,
      alias: aliasName,
      database: db,
      hash,
      hash8,
      versionedTable,
      versionedView,
      versionedReadView,
      fqVersionedTable,
      fqVersionedView,
      fqVersionedReadView,
      fqAliasView,
      tableDdl: mv.tableDdl,
      viewDdl: mv.viewDdl,
      readViewDdl,
      promoteSql,
      rollbackSql,
      cleanupSql: Object.freeze(cleanupSql),
      statements: Object.freeze([tableDdl, viewDdl, readViewDdl, promoteSql]),
      mv,
    });
  },
);
