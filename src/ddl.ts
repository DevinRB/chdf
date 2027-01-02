// Schema-as-code DDL generation, catalog migrations, and local twin seeding
// (`@chdf/chdf/ddl`; spec §3.2, §4.1, §4.6; L1, L2, L8, L10; decision 0239).
//
// Zero runtime dependencies, zero `node:*` imports, and zero Arrow/Flechette imports.
// Works identically in Node.js, Deno, Bun, Cloudflare Workers, and browsers.

import type {
  CatalogSnapshot,
  ChDtype,
  ColumnInfo,
  InsertRowOf,
  ProjectionInfo,
  Roles,
  RowJs,
  SchemaOfSpec,
  SchemaSpec,
  ScopedRoles,
  SkipIndexInfo,
  StandardSchemaV1Props,
  TableDefaultsSpec,
  TableInfo,
  TableRoles,
  Transport,
  WireRowOf,
  Frame,
} from "../spec/contracts.ts";
import { versionOf } from "./catalog.ts";
import { userName } from "./classify.ts";
import { connectionTransport } from "./connect.ts";
import { formatDtype, parseDtype } from "./dtype.ts";
import { fail, nearest } from "./errors.ts";
import { Fr, factsOf, tableRef } from "./frame.ts";
import { randomQueryId } from "./http-wire.ts";
import { readRoles } from "./load.ts";
import type { PlanNode } from "./plan.ts";
import {
  checkMvLatencyGuard,
  planMvVde,
  type MvLatencyGuardLimits,
  type MvLatencyGuardResult,
  type MvLatencyGuardSample,
  type MvLatencyGuardSpec,
  type MvVdeOptions,
  type MvVdePlan,
} from "./mv.ts";
import { diffCatalogs, fromDdl, tokens, type CatalogDiff } from "./pull.ts";
import { COMPILER_VERSION, quote, sourceKey, type Col } from "./sql.ts";
import { attachTypeStandardSchema, tableStandardSchema } from "./standard-schema.ts";
import { isPlainObject } from "./takes.ts";
import { json, type JsonTypeOptions, type TypeSpecImpl } from "./types.ts";
import { OPEN, closing, isPunct, isWord, parts, type Token } from "./viewmeta.ts";

export {
  checkMvLatencyGuard,
  json,
  planMvVde,
  type JsonTypeOptions,
  type MvLatencyGuardLimits,
  type MvLatencyGuardResult,
  type MvLatencyGuardSample,
  type MvLatencyGuardSpec,
  type MvVdeOptions,
  type MvVdePlan,
};

// ---- Public Types ------------------------------------------------------------------------------

export type TableEngineName =
  | "MergeTree"
  | "ReplacingMergeTree"
  | "SummingMergeTree"
  | "AggregatingMergeTree"
  | "CollapsingMergeTree"
  | "VersionedCollapsingMergeTree"
  | "Memory";

export type TableEngineSpec =
  | { readonly name: "MergeTree" }
  | { readonly name: "ReplacingMergeTree"; readonly version?: string; readonly isDeleted?: string }
  | { readonly name: "SummingMergeTree"; readonly columns?: readonly string[] }
  | { readonly name: "AggregatingMergeTree" }
  | { readonly name: "CollapsingMergeTree"; readonly sign: string }
  | { readonly name: "VersionedCollapsingMergeTree"; readonly sign: string; readonly version: string }
  | { readonly name: "Memory" };

export interface TableColumnDefault {
  readonly kind: "DEFAULT" | "MATERIALIZED" | "ALIAS";
  readonly expression: string;
}

export interface TableConstraintSpec {
  readonly name: string;
  readonly kind?: "check" | "assume";
  readonly expression: string;
}

export interface TableSkipIndexSpec {
  readonly name: string;
  readonly expression: string;
  readonly type: string;
  readonly granularity?: number;
}

export interface TableProjectionSpec {
  readonly name: string;
  readonly select?: string;
  readonly groupBy?: readonly string[];
  readonly orderBy: readonly string[];
}

export interface DefineTableSpec<
  S extends SchemaSpec = SchemaSpec,
  D = TableDefaultsSpec<S>,
> {
  readonly database: string;
  readonly name: string;
  readonly columns: S;
  readonly engine?: TableEngineName | TableEngineSpec;
  readonly orderBy?: string | readonly string[];
  readonly primaryKey?: string | readonly string[];
  readonly partitionBy?: string;
  readonly sampleBy?: string;
  readonly ttl?: string;
  readonly codecs?: Readonly<Partial<Record<keyof S & string, string>>>;
  readonly defaults?: D & TableDefaultsSpec<S>;
  readonly comments?: Readonly<Partial<Record<keyof S & string, string>>>;
  readonly constraints?: readonly TableConstraintSpec[];
  readonly indexes?: readonly TableSkipIndexSpec[];
  readonly projections?: readonly TableProjectionSpec[];
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  readonly tableComment?: string;
  readonly roles?: ScopedRoles<keyof S & string>;
}

export interface NormalizedTableDef {
  readonly database: string;
  readonly name: string;
  readonly columns: readonly {
    readonly name: string;
    readonly typeText: string;
    readonly codec?: string;
    readonly default?: TableColumnDefault;
    readonly comment?: string;
  }[];
  readonly engine: TableEngineSpec;
  readonly orderBy: readonly string[];
  readonly primaryKey: readonly string[];
  readonly partitionBy?: string;
  readonly sampleBy?: string;
  readonly ttl?: string;
  readonly constraints: readonly { readonly name: string; readonly kind: "check" | "assume"; readonly expression: string }[];
  readonly indexes: readonly TableSkipIndexSpec[];
  readonly projections: readonly TableProjectionSpec[];
  readonly settings: Readonly<Record<string, string | number | boolean>>;
  readonly tableComment?: string;
  readonly roles?: Roles;
}

export interface ToDdlOptions {
  readonly ifNotExists?: boolean;
  readonly onCluster?: string;
}

export interface DefinedTable<
  S extends SchemaSpec = SchemaSpec,
  D = {},
> extends Frame<SchemaOfSpec<S>> {
  readonly database: string;
  readonly table: string;
  /** Runtime frozen map from column name to `TypeSpec` descriptor (ADR 0243). */
  readonly columns: S;
  readonly tableDef: NormalizedTableDef;
  /** Phantom inferred row type matching `Table<SchemaOfSpec<S>>` JS values (ADR 0243). */
  readonly $inferRow: RowJs<SchemaOfSpec<S>>;
  /** Phantom inferred insert row shape honoring `DEFAULT`/`MATERIALIZED`/`ALIAS` metadata (ADR 0243). */
  readonly $inferInsert: InsertRowOf<SchemaOfSpec<S>, D>;
  /** Phantom inferred JSONEachRow wire row shape (ADR 0243). */
  readonly $inferWire: WireRowOf<SchemaOfSpec<S>>;
  /** Zero-dependency Standard Schema v1.1 validator and JSON Schema converter (L10, ADR 0243). */
  readonly "~standard": StandardSchemaV1Props<
    InsertRowOf<SchemaOfSpec<S>, D>,
    RowJs<SchemaOfSpec<S>>
  >;
  toDDL(options?: ToDdlOptions): string;
  toTableInfo(): TableInfo;
}

export interface SnapshotFromTablesOptions {
  readonly pulledAt?: string;
  readonly serverVersion?: string;
}

export interface SnapshotToDdlOptions {
  /** Map ClickHouse Cloud/cluster engines (`Shared*`, `Replicated*`, `Distributed`) to local equivalents (default `true`). */
  readonly localEngines?: boolean;
  /** Emit `IF NOT EXISTS` on CREATE statements (default `true`). */
  readonly ifNotExists?: boolean;
  /** Restrict emitted DDL to specific database names. */
  readonly databases?: readonly string[];
  /** Override target database name for all tables (single-db local twin). */
  readonly targetDatabase?: string;
  /** Optional `ON CLUSTER <name>` clause for CREATE statements. */
  readonly onCluster?: string;
  /** Optional fallback engine when a table has no usable local engine params (default `"MergeTree"`). */
  readonly fallbackEngine?: TableEngineName;
}

export interface SnapshotDdlPlan {
  readonly statements: readonly string[];
  readonly sql: string;
  readonly databases: readonly string[];
  readonly tables: readonly string[];
  readonly dictionaries: readonly string[];
  readonly skipped: readonly { readonly name: string; readonly reason: string }[];
}

export type MigrationOperationKind =
  | "create_database"
  | "create_table"
  | "add_column"
  | "modify_column"
  | "add_constraint"
  | "add_index"
  | "add_projection"
  | "drop_constraint"
  | "drop_index"
  | "drop_projection"
  | "modify_column_narrowing"
  | "drop_column"
  | "drop_table";

export interface MigrationStatement {
  readonly kind: MigrationOperationKind;
  readonly target: string;
  readonly sql: string;
  readonly destructive: boolean;
}

export type MigrationAdvisoryKind =
  | "drop_table"
  | "drop_column"
  | "drop_index"
  | "drop_projection"
  | "drop_constraint"
  | "narrowing_column"
  | "engine_change"
  | "sorting_key_change"
  | "primary_key_change"
  | "partition_key_change"
  | "sampling_key_change"
  | "dictionary_change"
  | "view_change";

export interface MigrationAdvisory {
  readonly kind: MigrationAdvisoryKind;
  readonly target: string;
  readonly reason: string;
  readonly sql?: string;
}

export interface PlanMigrationOptions {
  /** Allow destructive statements (`DROP TABLE`, `DROP COLUMN`, narrowing `MODIFY COLUMN`, etc.). Default `false`. */
  readonly allowDestructive?: boolean;
  /** Emit `IF NOT EXISTS` on additive CREATE statements (default `true`). */
  readonly ifNotExists?: boolean;
  /** Map Cloud/cluster engines to local equivalents when emitting CREATE TABLE (default `false`). */
  readonly localEngines?: boolean;
  /** Optional `ON CLUSTER <name>` clause for emitted DDL statements. */
  readonly onCluster?: string;
  /** Restrict migration planning to specific database names. */
  readonly databases?: readonly string[];
}

export interface MigrationPlan {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly statements: readonly string[];
  readonly operations: readonly MigrationStatement[];
  readonly blocked: readonly MigrationAdvisory[];
  readonly advisories: readonly MigrationAdvisory[];
  readonly sql: string;
  readonly hasChanges: boolean;
  readonly hasDestructive: boolean;
  readonly diff: CatalogDiff;
}

export interface DdlExecutable {
  exec?(statement: string): Promise<unknown> | unknown;
  queryAsync?(sql: string, opts?: { readonly format?: string }): Promise<unknown>;
  query?(sql: string, format?: string): unknown;
  execute?(request: unknown): Promise<{ readonly batches: AsyncIterable<Uint8Array> }>;
}

export interface SeedCatalogOptions extends SnapshotToDdlOptions {
  /** Plan statements without executing them against `conn` (default `false`). */
  readonly dryRun?: boolean;
}

export interface SeedCatalogResult {
  readonly statements: readonly string[];
  readonly executed: number;
  readonly databases: readonly string[];
  readonly tables: readonly string[];
  readonly dictionaries: readonly string[];
  readonly skipped: readonly { readonly name: string; readonly reason: string }[];
}

export type MigrationInput = CatalogSnapshot | readonly DefinedTable<any, any>[];

// ---- Constants & Internal Metadata Maps --------------------------------------------------------

const F = Object.freeze;
const DDL_DEFAULT_PULLED_AT = "1970-01-01T00:00:00Z";
const SETTING_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_SETTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SIMPLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const MERGETREE_ENGINES = new Set<string>([
  "MergeTree",
  "ReplacingMergeTree",
  "SummingMergeTree",
  "AggregatingMergeTree",
  "CollapsingMergeTree",
  "VersionedCollapsingMergeTree",
]);

const ALL_DEFINED_ENGINES = new Set<string>([...MERGETREE_ENGINES, "Memory"]);

const CLOUD_LOCAL_ENGINE_MAP: Readonly<Record<string, string>> = {
  SharedMergeTree: "MergeTree",
  SharedReplacingMergeTree: "ReplacingMergeTree",
  SharedSummingMergeTree: "SummingMergeTree",
  SharedAggregatingMergeTree: "AggregatingMergeTree",
  SharedCollapsingMergeTree: "CollapsingMergeTree",
  SharedVersionedCollapsingMergeTree: "VersionedCollapsingMergeTree",
  SharedGraphiteMergeTree: "MergeTree",
  ReplicatedMergeTree: "MergeTree",
  ReplicatedReplacingMergeTree: "ReplacingMergeTree",
  ReplicatedSummingMergeTree: "SummingMergeTree",
  ReplicatedAggregatingMergeTree: "AggregatingMergeTree",
  ReplicatedCollapsingMergeTree: "CollapsingMergeTree",
  ReplicatedVersionedCollapsingMergeTree: "VersionedCollapsingMergeTree",
  ReplicatedGraphiteMergeTree: "MergeTree",
  Distributed: "MergeTree",
};

const VIEW_ENGINES = new Set(["View", "MaterializedView", "LiveView", "WindowView", "ParameterizedView"]);

/** Stores full `NormalizedTableDef` metadata keyed by `TableInfo` or `CatalogSnapshot` table key. */
const TABLE_DEF_BY_INFO = /* @__PURE__ */ new WeakMap<TableInfo, NormalizedTableDef>();
const TABLE_DEFS_BY_SNAPSHOT = /* @__PURE__ */ new WeakMap<CatalogSnapshot, ReadonlyMap<string, NormalizedTableDef>>();

// ---- SQL Formatting & Safety Helpers (L8, L10) -------------------------------------------------

const SQL_STR_ESC: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  "'": "\\'",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\0": "\\0",
  "\b": "\\b",
  "\f": "\\f",
};

function sqlString(value: string): string {
  return `'${value.replace(/[\\'\n\r\t\0\b\f]/g, (c) => SQL_STR_ESC[c]!)}'`;
}

function sqlSettingValue(value: string | number | boolean, key: string): string {
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("E-TYPE", `Setting ${JSON.stringify(key)} must be a finite number.`);
    return String(value);
  }
  if (typeof value === "string") return sqlString(value);
  return fail("E-TYPE", `Setting ${JSON.stringify(key)} must be a string, number, or boolean.`);
}

/**
 * Reject empty fragments, unescaped statement terminators (`;`), and unbalanced brackets/quotes
 * in user-supplied DDL expression fragments (defaults, codecs, TTL, skip index, constraints).
 */
function assertSafeSqlFragment(expr: unknown, label: string): string {
  if (typeof expr !== "string") fail("E-TYPE", `${label} must be a string.`);
  const trimmed = expr.trim();
  if (!trimmed) fail("E-TYPE", `${label} cannot be empty.`);
  if (trimmed.includes("\0")) fail("E-NAME", `${label} cannot contain NUL bytes.`);
  const stack: string[] = [];
  const pairs: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };
  let quoteChar: string | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quoteChar) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quoteChar) quoteChar = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quoteChar = ch;
      continue;
    }
    if (ch === ";") {
      fail("E-NAME", `${label} cannot contain statement terminator ";".`);
    }
    if (ch === "-" && trimmed[i + 1] === "-") {
      fail("E-NAME", `${label} cannot contain SQL line comments.`);
    }
    if (ch === "/" && trimmed[i + 1] === "*") {
      fail("E-NAME", `${label} cannot contain SQL block comments.`);
    }
    if (ch in pairs) {
      stack.push(pairs[ch]!);
    } else if (ch === ")" || ch === "]" || ch === "}") {
      const expected = stack.pop();
      if (expected !== ch) fail("E-TYPE", `${label} has unbalanced brackets.`);
    }
  }
  if (quoteChar !== null) fail("E-TYPE", `${label} has an unterminated quote.`);
  if (stack.length > 0) fail("E-TYPE", `${label} has unbalanced brackets.`);
  return trimmed;
}

type KeyTokenRole = "normal" | "type" | "lambdaParam" | "lambdaRef" | "keyword";

interface KeyTokenAnalysis {
  readonly roles: readonly KeyTokenRole[];
  readonly invalidLambdaError?: string;
}

function analyzeKeyExprTokens(tokList: readonly Token[]): KeyTokenAnalysis {
  const roles = new Array<KeyTokenRole>(tokList.length).fill("normal");
  const parenStack: {
    readonly openIdx: number;
    readonly closeIdx: number;
    readonly openChar: string;
    readonly callFn?: string;
  }[] = [];
  const lambdaScopes: { readonly params: ReadonlySet<string>; readonly depth: number }[] = [];
  let invalidLambdaError: string | undefined;

  for (let i = 0; i < tokList.length; i++) {
    const tok = tokList[i]!;
    if (isPunct(tok, "::") && tokList[i + 1]?.kind === "word") {
      const typeEnd = isPunct(tokList[i + 2], "(") ? closing(tokList, i + 2) : i + 1;
      for (let k = i + 1; k <= typeEnd; k++) roles[k] = "type";
      i = typeEnd;
      continue;
    }
    if (tok.kind === "punct") {
      if (tok.text === "(") {
        const closeIdx = closing(tokList, i);
        if (isPunct(tokList[closeIdx + 1], "->")) {
          const items = closeIdx === i + 1 ? [] : parts(tokList, i + 1, closeIdx);
          const valid = items.every(
            (p) => p.length === 1 && (p[0]!.kind === "word" || p[0]!.kind === "quoted"),
          );
          if (valid) {
            for (let k = i + 1; k < closeIdx; k++) {
              if (tokList[k]!.kind === "word" || tokList[k]!.kind === "quoted") {
                roles[k] = "lambdaParam";
              }
            }
            lambdaScopes.push({ params: new Set(items.map((p) => p[0]!.value)), depth: parenStack.length });
          } else {
            invalidLambdaError ??= "invalid tuple lambda parameter list before '->'.";
            lambdaScopes.push({ params: new Set(), depth: parenStack.length });
          }
          i = closeIdx + 1;
          continue;
        }
        const prev = tokList[i - 1];
        const callFn = prev?.kind === "word" ? prev.text.toUpperCase() : undefined;
        parenStack.push({ openIdx: i, closeIdx, openChar: "(", ...(callFn ? { callFn } : {}) });
        if (callFn === "EXTRACT" && i + 2 < closeIdx && tokList[i + 1]?.kind === "word" && isWord(tokList[i + 2], "FROM")) {
          roles[i + 1] = "keyword";
          roles[i + 2] = "keyword";
        } else if (callFn === "TRIM") {
          let fromAt = -1;
          for (let k = i + 1; k < closeIdx; k++) {
            const sub = tokList[k]!;
            if (sub.kind === "punct" && OPEN[sub.text]) {
              k = closing(tokList, k);
              continue;
            }
            if (isWord(sub, "FROM")) {
              fromAt = k;
              break;
            }
          }
          if (fromAt > i + 1) {
            roles[fromAt] = "keyword";
            if (
              isWord(tokList[i + 1], "BOTH") ||
              isWord(tokList[i + 1], "LEADING") ||
              isWord(tokList[i + 1], "TRAILING")
            ) {
              roles[i + 1] = "keyword";
            }
          }
        } else if (callFn === "SUBSTRING" || callFn === "SUBSTR" || callFn === "OVERLAY") {
          for (let k = i + 1; k < closeIdx; k++) {
            const sub = tokList[k]!;
            if (sub.kind === "punct" && OPEN[sub.text]) {
              k = closing(tokList, k);
              continue;
            }
            if (
              isWord(sub, "FROM") ||
              isWord(sub, "FOR") ||
              (callFn === "OVERLAY" && isWord(sub, "PLACING"))
            ) {
              roles[k] = "keyword";
            }
          }
        }
        continue;
      }
      if (tok.text === "[" || tok.text === "{") {
        parenStack.push({ openIdx: i, closeIdx: closing(tokList, i), openChar: tok.text });
        continue;
      }
      if (tok.text === ")" || tok.text === "]" || tok.text === "}") {
        parenStack.pop();
        while (lambdaScopes.length > 0 && lambdaScopes[lambdaScopes.length - 1]!.depth > parenStack.length) {
          lambdaScopes.pop();
        }
        continue;
      }
      if (tok.text === ",") {
        while (lambdaScopes.length > 0 && lambdaScopes[lambdaScopes.length - 1]!.depth >= parenStack.length) {
          lambdaScopes.pop();
        }
        continue;
      }
      continue;
    }

    if (roles[i] !== "normal") continue;
    const isDottedMember = i > 0 && isPunct(tokList[i - 1], ".");
    if (!isDottedMember && (tok.kind === "word" || tok.kind === "quoted") && isPunct(tokList[i + 1], "->")) {
      roles[i] = "lambdaParam";
      lambdaScopes.push({ params: new Set([tok.value]), depth: parenStack.length });
      i += 1;
      continue;
    }
    const top = parenStack[parenStack.length - 1];
    if (tok.kind === "word" && tok.text.toUpperCase() === "AS" && top?.openChar === "(" && i + 1 < top.closeIdx) {
      roles[i] = "keyword";
      for (let k = i + 1; k < top.closeIdx; k++) roles[k] = "type";
      i = top.closeIdx - 1;
      continue;
    }
    const isFuncCall = tok.kind === "word" && isPunct(tokList[i + 1], "(");
    if (
      (tok.kind === "word" || tok.kind === "quoted") &&
      !isFuncCall &&
      !isDottedMember &&
      lambdaScopes.some((s) => s.params.has(tok.value))
    ) {
      roles[i] = "lambdaRef";
    }
  }

  return { roles, ...(invalidLambdaError ? { invalidLambdaError } : {}) };
}

function quoteIfColumn(expr: string, colSet: ReadonlySet<string>): string {
  if (colSet.has(expr)) return quote(expr);
  const trimmed = expr.trim();
  if (colSet.has(trimmed)) return quote(trimmed);
  const safe = assertSafeSqlFragment(trimmed, "Key expression");
  let tokList: Token[];
  try {
    tokList = tokens(safe);
  } catch {
    return safe;
  }
  const { roles } = analyzeKeyExprTokens(tokList);
  let out = "";
  let cursor = 0;
  for (let i = 0; i < tokList.length; i++) {
    const tok = tokList[i]!;
    const role = roles[i]!;
    out += safe.slice(cursor, tok.from);
    const next = tokList[i + 1];
    const prev = tokList[i - 1];
    const isFuncCall = tok.kind === "word" && next?.kind === "punct" && next.text === "(";
    const isDottedMember = prev?.kind === "punct" && prev.text === ".";
    if (role !== "normal") {
      out += tok.text;
    } else if (tok.kind === "word" && !isFuncCall && !isDottedMember && colSet.has(tok.value)) {
      out += quote(tok.value);
    } else if (tok.kind === "quoted") {
      out += quote(tok.value);
    } else {
      out += tok.text;
    }
    cursor = tok.to;
  }
  out += safe.slice(cursor);
  return out;
}

const EXTRACT_UNIT_TO_FN: Readonly<Record<string, string>> = {
  YEAR: "toYear",
  YEARS: "toYear",
  YYYY: "toYear",
  QUARTER: "toQuarter",
  QUARTERS: "toQuarter",
  MONTH: "toMonth",
  MONTHS: "toMonth",
  WEEK: "toISOWeek",
  WEEKS: "toISOWeek",
  DAY: "toDayOfMonth",
  DAYS: "toDayOfMonth",
  DAYOFMONTH: "toDayOfMonth",
  DAYOFWEEK: "toDayOfWeek",
  DOW: "toDayOfWeek",
  DAYOFYEAR: "toDayOfYear",
  DOY: "toDayOfYear",
  HOUR: "toHour",
  HOURS: "toHour",
  MINUTE: "toMinute",
  MINUTES: "toMinute",
  SECOND: "toSecond",
  SECONDS: "toSecond",
};

function stripParensTokens(list: readonly Token[]): readonly Token[] {
  let cur = list;
  while (cur.length >= 2 && isPunct(cur[0], "(") && closing(cur, 0) === cur.length - 1) {
    cur = cur.slice(1, cur.length - 1);
  }
  return cur;
}

function renderRawTypeTokens(list: readonly Token[]): string {
  let out = "";
  for (let i = 0; i < list.length; i++) {
    const prev = list[i - 1];
    const tok = list[i]!;
    if (prev) {
      const noSpaceAfter = isPunct(prev, "(") || isPunct(prev, "[") || isPunct(prev, ".") || (isPunct(prev, "-") && tok.kind === "number");
      const noSpaceBefore = isPunct(tok, "(") || isPunct(tok, ")") || isPunct(tok, "[") || isPunct(tok, "]") || isPunct(tok, ",") || isPunct(tok, ".");
      if (!noSpaceAfter && !noSpaceBefore) out += " ";
    }
    out += tok.text;
  }
  return out;
}

function canonicalizeKeyTypeText(rawType: string): string {
  const trimmed = rawType.trim();
  if (!trimmed) return trimmed;
  const parsed = parseDtype(trimmed);
  return parsed.kind === "opaque" ? trimmed : formatDtype(parsed);
}

function escapeSqlSingleQuote(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function formatNormalizedIdent(tok: Token): string {
  if (tok.kind === "quoted") {
    return SIMPLE_IDENT_RE.test(tok.value) ? tok.value : quote(tok.value);
  }
  return tok.text;
}

function normalizeKeyTokens(rawList: readonly Token[]): string {
  if (rawList.length === 0) return "";

  // Check for top-level lambda `param -> body` or `(p1, p2) -> body`.
  for (let k = 0; k < rawList.length; k++) {
    const t = rawList[k]!;
    if (t.kind === "punct" && OPEN[t.text]) {
      k = closing(rawList, k);
      continue;
    }
    if (isPunct(t, "->")) {
      const lhsTokens = rawList.slice(0, k);
      const rhsTokens = stripParensTokens(rawList.slice(k + 1));
      let lhsSql: string;
      if (lhsTokens.length >= 2 && isPunct(lhsTokens[0], "(") && closing(lhsTokens, 0) === lhsTokens.length - 1) {
        const items = lhsTokens.length === 2 ? [] : parts(lhsTokens, 1, lhsTokens.length - 1);
        if (items.length === 1 && items[0]!.length === 1 && (items[0]![0]!.kind === "word" || items[0]![0]!.kind === "quoted")) {
          lhsSql = formatNormalizedIdent(items[0]![0]!);
        } else {
          lhsSql = `(${items.map((p) => normalizeKeyTokens(p)).join(", ")})`;
        }
      } else {
        lhsSql = normalizeKeyTokens(lhsTokens);
      }
      return `${lhsSql} -> ${normalizeKeyTokens(rhsTokens)}`;
    }
  }

  const NON_CALL_KEYWORDS = new Set([
    "AND", "OR", "NOT", "IN", "CASE", "WHEN", "THEN", "ELSE", "AS", "FROM", "FOR",
  ]);
  const pieces: { text: string; kind: "atom" | "op" | "word" | "comma" | "unary" }[] = [];

  for (let i = 0; i < rawList.length; i++) {
    const tok = rawList[i]!;

    if (
      isPunct(tok, "::") &&
      rawList[i + 1]?.kind === "word" &&
      pieces.length > 0 &&
      pieces[pieces.length - 1]!.kind === "atom"
    ) {
      const typeEnd = isPunct(rawList[i + 2], "(") ? closing(rawList, i + 2) : i + 1;
      const canonType = canonicalizeKeyTypeText(renderRawTypeTokens(rawList.slice(i + 1, typeEnd + 1)));
      const prevAtom = stripOuterParensIfBalanced(pieces.pop()!.text);
      pieces.push({ text: `CAST(${prevAtom}, '${escapeSqlSingleQuote(canonType)}')`, kind: "atom" });
      i = typeEnd;
      continue;
    }

    if (
      isPunct(tok, ".") &&
      rawList[i + 1] &&
      (rawList[i + 1]!.kind === "word" || rawList[i + 1]!.kind === "quoted" || rawList[i + 1]!.kind === "number") &&
      pieces.length > 0 &&
      pieces[pieces.length - 1]!.kind === "atom"
    ) {
      const memberText = formatNormalizedIdent(rawList[i + 1]!);
      pieces[pieces.length - 1] = { text: `${pieces[pieces.length - 1]!.text}.${memberText}`, kind: "atom" };
      i += 1;
      continue;
    }

    if (tok.kind === "word" && isPunct(rawList[i + 1], "(") && !NON_CALL_KEYWORDS.has(tok.text.toUpperCase())) {
      const openIdx = i + 1;
      const closeIdx = closing(rawList, openIdx);
      const upperFn = tok.text.toUpperCase();

      if (upperFn === "CAST") {
        let asIdx = -1;
        for (let k = openIdx + 1; k < closeIdx; k++) {
          const sub = rawList[k]!;
          if (sub.kind === "punct" && OPEN[sub.text]) {
            k = closing(rawList, k);
            continue;
          }
          if (isWord(sub, "AS")) {
            asIdx = k;
            break;
          }
        }
        if (asIdx > openIdx + 1 && asIdx + 1 < closeIdx) {
          const argSql = normalizeKeyTokens(stripParensTokens(rawList.slice(openIdx + 1, asIdx)));
          const canonType = canonicalizeKeyTypeText(renderRawTypeTokens(rawList.slice(asIdx + 1, closeIdx)));
          pieces.push({ text: `CAST(${argSql}, '${escapeSqlSingleQuote(canonType)}')`, kind: "atom" });
          i = closeIdx;
          continue;
        }
        const args = closeIdx === openIdx + 1 ? [] : parts(rawList, openIdx + 1, closeIdx);
        if (args.length === 2 && args[1]!.length === 1 && args[1]![0]!.kind === "string") {
          const argSql = normalizeKeyTokens(stripParensTokens(args[0]!));
          const canonType = canonicalizeKeyTypeText(args[1]![0]!.value);
          pieces.push({ text: `CAST(${argSql}, '${escapeSqlSingleQuote(canonType)}')`, kind: "atom" });
          i = closeIdx;
          continue;
        }
      }

      if (
        upperFn === "EXTRACT" &&
        openIdx + 3 < closeIdx &&
        rawList[openIdx + 1]?.kind === "word" &&
        isWord(rawList[openIdx + 2], "FROM")
      ) {
        const mappedFn = EXTRACT_UNIT_TO_FN[rawList[openIdx + 1]!.text.toUpperCase()];
        if (mappedFn) {
          const argSql = normalizeKeyTokens(stripParensTokens(rawList.slice(openIdx + 3, closeIdx)));
          pieces.push({ text: `${mappedFn}(${argSql})`, kind: "atom" });
          i = closeIdx;
          continue;
        }
      }

      if (upperFn === "TRIM") {
        let fromIdx = -1;
        for (let k = openIdx + 1; k < closeIdx; k++) {
          const sub = rawList[k]!;
          if (sub.kind === "punct" && OPEN[sub.text]) {
            k = closing(rawList, k);
            continue;
          }
          if (isWord(sub, "FROM")) {
            fromIdx = k;
            break;
          }
        }
        if (fromIdx > openIdx + 1 && fromIdx + 1 < closeIdx) {
          const head = rawList.slice(openIdx + 1, fromIdx);
          const strTokens = stripParensTokens(rawList.slice(fromIdx + 1, closeIdx));
          let trimFn = "trimBoth";
          let charTokens = head;
          if (head.length >= 1 && head[0]!.kind === "word") {
            const mode = head[0]!.text.toUpperCase();
            if (mode === "BOTH") {
              trimFn = "trimBoth";
              charTokens = head.slice(1);
            } else if (mode === "LEADING") {
              trimFn = "trimLeft";
              charTokens = head.slice(1);
            } else if (mode === "TRAILING") {
              trimFn = "trimRight";
              charTokens = head.slice(1);
            }
          }
          const strSql = normalizeKeyTokens(strTokens);
          const rendered =
            charTokens.length > 0
              ? `${trimFn}(${strSql}, ${normalizeKeyTokens(stripParensTokens(charTokens))})`
              : `${trimFn}(${strSql})`;
          pieces.push({ text: rendered, kind: "atom" });
          i = closeIdx;
          continue;
        }
        const args = closeIdx === openIdx + 1 ? [] : parts(rawList, openIdx + 1, closeIdx);
        if (args.length === 1 && args[0]!.length > 0) {
          pieces.push({ text: `trimBoth(${normalizeKeyTokens(stripParensTokens(args[0]!))})`, kind: "atom" });
          i = closeIdx;
          continue;
        }
      }

      const args = closeIdx === openIdx + 1 ? [] : parts(rawList, openIdx + 1, closeIdx);
      const argsSql = args.map((a) => normalizeKeyTokens(a)).join(", ");
      pieces.push({ text: `${tok.text}(${argsSql})`, kind: "atom" });
      i = closeIdx;
      continue;
    }

    if (isPunct(tok, "(")) {
      const closeIdx = closing(rawList, i);
      const items = closeIdx === i + 1 ? [] : parts(rawList, i + 1, closeIdx);
      pieces.push({ text: `(${items.map((a) => normalizeKeyTokens(a)).join(", ")})`, kind: "atom" });
      i = closeIdx;
      continue;
    }

    if (isPunct(tok, "[")) {
      const closeIdx = closing(rawList, i);
      const items = closeIdx === i + 1 ? [] : parts(rawList, i + 1, closeIdx);
      const innerSql = items.map((a) => normalizeKeyTokens(a)).join(", ");
      if (pieces.length > 0 && pieces[pieces.length - 1]!.kind === "atom") {
        pieces[pieces.length - 1] = { text: `${pieces[pieces.length - 1]!.text}[${innerSql}]`, kind: "atom" };
      } else {
        pieces.push({ text: `[${innerSql}]`, kind: "atom" });
      }
      i = closeIdx;
      continue;
    }

    if (tok.kind === "quoted") {
      pieces.push({ text: formatNormalizedIdent(tok), kind: "atom" });
      continue;
    }

    if (tok.kind === "word") {
      const upper = tok.text.toUpperCase();
      const isKw = KEY_EXPR_SQL_KEYWORDS.has(upper) && upper !== "TRUE" && upper !== "FALSE" && upper !== "NULL";
      pieces.push({ text: tok.text, kind: isKw ? "word" : "atom" });
      continue;
    }

    if (tok.kind === "number" || tok.kind === "string") {
      pieces.push({ text: tok.text, kind: "atom" });
      continue;
    }

    if (isPunct(tok, ",")) {
      pieces.push({ text: ",", kind: "comma" });
      continue;
    }

    const prevKind = pieces[pieces.length - 1]?.kind;
    if (
      (tok.text === "-" || tok.text === "+") &&
      (prevKind === undefined || prevKind === "op" || prevKind === "word" || prevKind === "comma" || prevKind === "unary")
    ) {
      pieces.push({ text: tok.text, kind: "unary" });
      continue;
    }

    pieces.push({ text: tok.text, kind: "op" });
  }

  let out = "";
  for (let idx = 0; idx < pieces.length; idx++) {
    const p = pieces[idx]!;
    if (idx === 0) {
      out += p.text;
    } else if (p.kind === "comma" || pieces[idx - 1]!.kind === "unary") {
      out += p.text;
    } else {
      out += ` ${p.text}`;
    }
  }
  return out;
}

/**
 * Canonicalize ClickHouse key/constraint/index expressions for comparison against `system.tables`
 * and `fromDdl()` (stripping redundant backticks on simple identifiers, unifying `CAST`/`::`,
 * `EXTRACT`, `TRIM`, and lambda body outer parentheses while keeping L8 quoting intact in emitted DDL).
 */
function normalizeExprForCompare(expr: string): string {
  const trimmed = expr.trim();
  if (!trimmed) return "";
  try {
    const tokList = tokens(trimmed);
    return normalizeKeyTokens(tokList);
  } catch {
    return trimmed;
  }
}

function normalizeKeyListForCompare(keys: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const raw of keys) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      let cur: readonly Token[] = stripParensTokens(tokens(trimmed));
      while (
        cur.length >= 3 &&
        isWord(cur[0], "TUPLE") &&
        isPunct(cur[1], "(") &&
        closing(cur, 1) === cur.length - 1
      ) {
        cur = stripParensTokens(cur.slice(2, cur.length - 1));
      }
      if (cur.length === 0) continue;
      for (const part of parts(cur)) {
        if (!part.length) continue;
        const norm = normalizeKeyTokens(stripParensTokens(part));
        if (norm) out.push(norm);
      }
    } catch {
      out.push(trimmed);
    }
  }
  return out;
}

function stripOuterParensIfBalanced(expr: string): string {
  let s = expr.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let quoteChar: string | null = null;
    let wrapsWhole = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (quoteChar) {
        if (ch === "\\") { i++; continue; }
        if (ch === quoteChar) quoteChar = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") { quoteChar = ch; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0 && i < s.length - 1) { wrapsWhole = false; break; }
      }
    }
    if (!wrapsWhole || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function wrapConstraintExpr(expr: string, label: string): string {
  return `(${stripOuterParensIfBalanced(assertSafeSqlFragment(expr, label))})`;
}

function validateColumnRef(colName: unknown, validCols: readonly string[], validSet: ReadonlySet<string>, label: string): string {
  const clean = userName(colName, label);
  if (!validSet.has(clean)) {
    const hint = nearest(clean, validCols);
    fail("E-NAME", `${label} references unknown column ${JSON.stringify(clean)}.`, {
      ...(hint ? { suggestion: `Did you mean ${JSON.stringify(hint)}?` } : {}),
    });
  }
  return clean;
}

function validateOnCluster(onCluster: string | undefined): string {
  if (onCluster === undefined) return "";
  return ` ON CLUSTER ${quote(userName(onCluster, "onCluster"))}`;
}

function tableKey(database: string, table: string): string {
  return `${database}\0${table}`;
}

function qualifiedTableLabel(database: string, table: string): string {
  return `${database}.${table}`;
}

function quotedQualifiedTable(database: string, table: string): string {
  return `${quote(database)}.${quote(table)}`;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isMergeTreeFamily(engineName: string): boolean {
  return engineName.endsWith("MergeTree");
}

function normalizeTableEngine(
  rawEngine: TableEngineName | TableEngineSpec | undefined,
  colNames: readonly string[],
  colSet: ReadonlySet<string>,
): TableEngineSpec {
  if (rawEngine === undefined) return F({ name: "MergeTree" });
  if (typeof rawEngine === "string") {
    if (!ALL_DEFINED_ENGINES.has(rawEngine)) {
      fail("E-TYPE", `Unsupported table engine ${JSON.stringify(rawEngine)}.`, {
        suggestion: `Expected one of: ${[...ALL_DEFINED_ENGINES].join(", ")}.`,
      });
    }
    if (rawEngine === "CollapsingMergeTree") {
      fail("E-TYPE", 'CollapsingMergeTree requires a sign column: pass { name: "CollapsingMergeTree", sign: "signCol" }.');
    }
    if (rawEngine === "VersionedCollapsingMergeTree") {
      fail("E-TYPE", 'VersionedCollapsingMergeTree requires sign and version columns: pass { name: "VersionedCollapsingMergeTree", sign: "signCol", version: "verCol" }.');
    }
    return F({ name: rawEngine as "MergeTree" | "ReplacingMergeTree" | "SummingMergeTree" | "AggregatingMergeTree" | "Memory" });
  }
  if (!isPlainObject(rawEngine) || typeof rawEngine["name"] !== "string") {
    fail("E-TYPE", "defineTable() engine must be an engine name string or { name, ... } object.");
  }
  const name = rawEngine["name"];
  if (!ALL_DEFINED_ENGINES.has(name)) {
    fail("E-TYPE", `Unsupported table engine ${JSON.stringify(name)}.`, {
      suggestion: `Expected one of: ${[...ALL_DEFINED_ENGINES].join(", ")}.`,
    });
  }
  switch (name) {
    case "MergeTree":
    case "AggregatingMergeTree":
    case "Memory":
      return F({ name });
    case "ReplacingMergeTree": {
      const version = rawEngine["version"] !== undefined
        ? validateColumnRef(rawEngine["version"], colNames, colSet, "ReplacingMergeTree version column")
        : undefined;
      const isDeleted = rawEngine["isDeleted"] !== undefined
        ? validateColumnRef(rawEngine["isDeleted"], colNames, colSet, "ReplacingMergeTree isDeleted column")
        : undefined;
      if (isDeleted !== undefined && version === undefined) {
        fail("E-TYPE", "ReplacingMergeTree isDeleted requires version to also be specified.");
      }
      return F({
        name: "ReplacingMergeTree",
        ...(version !== undefined ? { version } : {}),
        ...(isDeleted !== undefined ? { isDeleted } : {}),
      });
    }
    case "SummingMergeTree": {
      const rawCols = rawEngine["columns"];
      if (rawCols === undefined) return F({ name: "SummingMergeTree" });
      if (!Array.isArray(rawCols)) fail("E-TYPE", "SummingMergeTree columns must be an array of column names.");
      const sumCols = rawCols.map((c) => validateColumnRef(c, colNames, colSet, "SummingMergeTree column"));
      return F({ name: "SummingMergeTree", columns: F(sumCols) });
    }
    case "CollapsingMergeTree": {
      if (rawEngine["sign"] === undefined) {
        fail("E-TYPE", "CollapsingMergeTree requires a sign column.");
      }
      const sign = validateColumnRef(rawEngine["sign"], colNames, colSet, "CollapsingMergeTree sign column");
      return F({ name: "CollapsingMergeTree", sign });
    }
    case "VersionedCollapsingMergeTree": {
      if (rawEngine["sign"] === undefined || rawEngine["version"] === undefined) {
        fail("E-TYPE", "VersionedCollapsingMergeTree requires both sign and version columns.");
      }
      const sign = validateColumnRef(rawEngine["sign"], colNames, colSet, "VersionedCollapsingMergeTree sign column");
      const version = validateColumnRef(rawEngine["version"], colNames, colSet, "VersionedCollapsingMergeTree version column");
      return F({ name: "VersionedCollapsingMergeTree", sign, version });
    }
    default:
      return fail("E-TYPE", `Unsupported table engine ${JSON.stringify(name)}.`);
  }
}

function renderEngineSpec(engine: TableEngineSpec): string {
  switch (engine.name) {
    case "MergeTree":
    case "AggregatingMergeTree":
    case "Memory":
      return `${engine.name}${engine.name === "Memory" ? "" : "()"}`;
    case "ReplacingMergeTree": {
      const args: string[] = [];
      if (engine.version !== undefined) args.push(quote(engine.version));
      if (engine.isDeleted !== undefined) args.push(quote(engine.isDeleted));
      return `ReplacingMergeTree(${args.join(", ")})`;
    }
    case "SummingMergeTree": {
      if (!engine.columns?.length) return "SummingMergeTree()";
      const list = engine.columns.length === 1 ? quote(engine.columns[0]!) : `(${engine.columns.map(quote).join(", ")})`;
      return `SummingMergeTree(${list})`;
    }
    case "CollapsingMergeTree":
      return `CollapsingMergeTree(${quote(engine.sign)})`;
    case "VersionedCollapsingMergeTree":
      return `VersionedCollapsingMergeTree(${quote(engine.sign)}, ${quote(engine.version)})`;
  }
}

function renderKeyTuple(keys: readonly string[], colSet: ReadonlySet<string>): string {
  if (keys.length === 0) return "tuple()";
  if (keys.length === 1) return quoteIfColumn(keys[0]!, colSet);
  return `(${keys.map((k) => quoteIfColumn(k, colSet)).join(", ")})`;
}

function renderColumnDefinition(col: {
  readonly name: string;
  readonly typeText: string;
  readonly codec?: string;
  readonly default?: TableColumnDefault;
  readonly comment?: string;
}): string {
  const safeType = assertSafeSqlFragment(col.typeText, `Column ${JSON.stringify(col.name)} type`);
  const parts = [`${quote(col.name)} ${safeType}`];
  if (col.default) parts.push(`${col.default.kind} ${col.default.expression}`);
  if (col.comment !== undefined) parts.push(`COMMENT ${sqlString(col.comment)}`);
  if (col.codec !== undefined) parts.push(`CODEC(${col.codec})`);
  return parts.join(" ");
}

const SAFE_ENGINE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function formatGranularity(granularity: unknown, label: string): string {
  if (granularity === undefined) return "";
  if (typeof granularity !== "number" || !Number.isSafeInteger(granularity) || granularity < 1) {
    fail("E-TYPE", `${label} granularity must be a positive integer, got ${JSON.stringify(granularity)}.`);
  }
  return ` GRANULARITY ${granularity}`;
}

function validateEngineBase(rawEngine: unknown, label: string): string {
  if (typeof rawEngine !== "string") {
    fail("E-NAME", `${label} engine must be a non-empty identifier string, got ${JSON.stringify(rawEngine)}.`);
  }
  const trimmed = rawEngine.trim();
  const baseMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
  if (!baseMatch || !SAFE_ENGINE_RE.test(baseMatch[1]!)) {
    fail("E-NAME", `${label} engine ${JSON.stringify(rawEngine)} is not a valid ClickHouse engine identifier.`);
  }
  const rest = trimmed.slice(baseMatch[1]!.length).trim();
  if (rest.length > 0) {
    if (!rest.startsWith("(") || !rest.endsWith(")")) {
      fail("E-NAME", `${label} engine ${JSON.stringify(rawEngine)} contains invalid trailing tokens.`);
    }
    const safeRest = assertSafeSqlFragment(rest, `${label} engine arguments`);
    if (stripOuterParensIfBalanced(safeRest) === safeRest) {
      fail("E-NAME", `${label} engine ${JSON.stringify(rawEngine)} contains invalid trailing tokens.`);
    }
  }
  return baseMatch[1]!;
}

function renderTableDefDdl(def: NormalizedTableDef, options: ToDdlOptions = {}): string {
  const ifNotExists = options.ifNotExists !== false;
  const cluster = validateOnCluster(options.onCluster);
  const colSet = new Set(def.columns.map((c) => c.name));
  const body: string[] = def.columns.map(renderColumnDefinition);

  for (const c of def.constraints) {
    body.push(`CONSTRAINT ${quote(c.name)} ${c.kind === "assume" ? "ASSUME" : "CHECK"} ${wrapConstraintExpr(c.expression, `Constraint ${c.name}`)}`);
  }
  for (const idx of def.indexes) {
    const expr = quoteIfColumn(idx.expression, colSet);
    const gran = formatGranularity(idx.granularity, `Index ${idx.name}`);
    body.push(`INDEX ${quote(idx.name)} ${expr} TYPE ${idx.type}${gran}`);
  }
  for (const proj of def.projections) {
    const clauses = [`SELECT ${proj.select ?? "*"}`];
    if (proj.groupBy?.length) clauses.push(`GROUP BY ${proj.groupBy.map((g) => quoteIfColumn(g, colSet)).join(", ")}`);
    if (proj.orderBy.length) clauses.push(`ORDER BY ${proj.orderBy.map((o) => quoteIfColumn(o, colSet)).join(", ")}`);
    body.push(`PROJECTION ${quote(proj.name)} (${clauses.join(" ")})`);
  }

  const lines: string[] = [
    `CREATE TABLE${ifNotExists ? " IF NOT EXISTS" : ""} ${quotedQualifiedTable(def.database, def.name)}${cluster} (`,
    body.map((item) => `  ${item}`).join(",\n"),
    `)`,
    `ENGINE = ${renderEngineSpec(def.engine)}`,
  ];

  if (isMergeTreeFamily(def.engine.name)) {
    if (def.partitionBy !== undefined) lines.push(`PARTITION BY ${quoteIfColumn(def.partitionBy, colSet)}`);
    const primaryDiffers =
      def.primaryKey.length > 0 &&
      (def.primaryKey.length !== def.orderBy.length || def.primaryKey.some((k, i) => k !== def.orderBy[i]));
    if (primaryDiffers) lines.push(`PRIMARY KEY ${renderKeyTuple(def.primaryKey, colSet)}`);
    lines.push(`ORDER BY ${renderKeyTuple(def.orderBy, colSet)}`);
    if (def.sampleBy !== undefined) lines.push(`SAMPLE BY ${quoteIfColumn(def.sampleBy, colSet)}`);
    if (def.ttl !== undefined) lines.push(`TTL ${def.ttl}`);
  }

  const settingKeys = Object.keys(def.settings).sort(cmpStr);
  if (settingKeys.length > 0) {
    lines.push(`SETTINGS ${settingKeys.map((k) => `${k} = ${sqlSettingValue(def.settings[k]!, k)}`).join(", ")}`);
  }
  if (def.tableComment !== undefined) {
    lines.push(`COMMENT ${sqlString(def.tableComment)}`);
  }
  return lines.join("\n");
}

// ---- Engine Mapping (Cloud/Cluster -> Local) ---------------------------------------------------

/**
 * Map a ClickHouse Cloud or cluster engine name (for example `SharedMergeTree`,
 * `ReplicatedReplacingMergeTree(...)`, or `Distributed(...)`) to its local single-node equivalent.
 */
export function mapToLocalEngine(engine: string): string {
  const trimmed = engine.trim();
  const baseMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
  if (!baseMatch) return trimmed;
  const base = baseMatch[1]!;
  const mapped = CLOUD_LOCAL_ENGINE_MAP[base];
  if (mapped) return mapped;
  return base;
}

// ---- DefinedTable Class & defineTable() --------------------------------------------------------

class DefinedTableFrame extends Fr {
  readonly database: string;
  readonly table: string;
  readonly columns: Readonly<Record<string, unknown>>;
  readonly tableDef: NormalizedTableDef;
  readonly #toDDL: (options?: ToDdlOptions) => string;
  readonly #toTableInfo: () => TableInfo;

  constructor(
    node: PlanNode,
    cols: readonly Col[],
    database: string,
    table: string,
    columns: Readonly<Record<string, unknown>>,
    facts: ReturnType<typeof factsOf>,
    tableDef: NormalizedTableDef,
    toDDL: (options?: ToDdlOptions) => string,
    toTableInfo: () => TableInfo,
  ) {
    super(node, cols, new Map([[sourceKey(database, table), cols]]), new Map(), undefined, undefined, facts);
    this.database = database;
    this.table = table;
    const wrappedCols: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(columns)) wrappedCols[k] = attachTypeStandardSchema(v);
    this.columns = F(wrappedCols);
    this.tableDef = tableDef;
    this.#toDDL = toDDL;
    this.#toTableInfo = toTableInfo;
    let cachedStd: StandardSchemaV1Props<any, any> | undefined;
    Object.defineProperty(this, "~standard", {
      get: () => (cachedStd ??= tableStandardSchema(this.columns as Readonly<Record<string, TypeSpecImpl>>, this.tableDef.columns)),
      configurable: true,
    });
    F(this);
  }

  toDDL(options?: ToDdlOptions): string {
    return this.#toDDL(options);
  }

  toTableInfo(): TableInfo {
    return this.#toTableInfo();
  }
}

const FORBIDDEN_KEY_DDL_KEYWORDS = /* @__PURE__ */ new Set([
  "DROP",
  "ALTER",
  "CREATE",
  "INSERT",
  "DELETE",
  "UPDATE",
  "TRUNCATE",
  "ATTACH",
  "DETACH",
  "RENAME",
  "GRANT",
  "REVOKE",
  "SYSTEM",
  "KILL",
  "OPTIMIZE",
  "EXCHANGE",
  "SELECT",
  "UNION",
  "OUTFILE",
  "INTO",
  "FROM",
  "SETTINGS",
  "ENGINE",
  "PARTITION",
  "PRIMARY",
  "SAMPLE",
  "TTL",
]);

const KEY_EXPR_SQL_KEYWORDS = /* @__PURE__ */ new Set([
  "AND",
  "OR",
  "NOT",
  "IS",
  "NULL",
  "TRUE",
  "FALSE",
  "IN",
  "BETWEEN",
  "LIKE",
  "ILIKE",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "ASC",
  "DESC",
  "NULLS",
  "FIRST",
  "LAST",
  "INTERVAL",
  "NANOSECOND",
  "MICROSECOND",
  "MILLISECOND",
  "SECOND",
  "MINUTE",
  "HOUR",
  "DAY",
  "WEEK",
  "MONTH",
  "QUARTER",
  "YEAR",
  "BOTH",
  "LEADING",
  "TRAILING",
  "DIV",
  "MOD",
  "GLOBAL",
  "COLLATE",
]);

function validateKeyExpr(
  raw: unknown,
  colNames: readonly string[],
  colSet: ReadonlySet<string>,
  label: string,
): string {
  if (typeof raw !== "string") {
    fail("E-TYPE", `${label} entries must be column names or SQL expression strings.`);
  }
  if (colSet.has(raw)) return raw;
  const safe = assertSafeSqlFragment(raw, label);
  if (colSet.has(safe)) return safe;
  if (SIMPLE_IDENT_RE.test(safe)) {
    const hint = nearest(safe, colNames);
    fail("E-NAME", `${label} references unknown column ${JSON.stringify(safe)}.`, {
      ...(hint ? { suggestion: `Did you mean ${JSON.stringify(hint)}?` } : {}),
    });
  }
  let tokList: Token[];
  try {
    tokList = tokens(safe);
  } catch (err) {
    fail("E-NAME", `${label} expression ${JSON.stringify(safe)} is not a valid SQL expression: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (tokList.length === 0) {
    fail("E-TYPE", `${label} cannot be empty.`);
  }
  const { roles, invalidLambdaError } = analyzeKeyExprTokens(tokList);
  if (invalidLambdaError) {
    fail("E-TYPE", `${label} expression ${JSON.stringify(safe)}: ${invalidLambdaError}`);
  }
  let depth = 0;
  for (let i = 0; i < tokList.length; i++) {
    const tok = tokList[i]!;
    const prev = tokList[i - 1];
    const next = tokList[i + 1];
    const role = roles[i]!;
    if (tok.kind === "punct") {
      if (tok.text === "(" || tok.text === "[" || tok.text === "{") {
        depth++;
      } else if (tok.text === ")" || tok.text === "]" || tok.text === "}") {
        depth--;
      } else if (tok.text === "," && depth === 0) {
        fail("E-TYPE", `${label} entry ${JSON.stringify(safe)} contains a top-level comma; pass multiple key expressions as an array.`);
      }
      continue;
    }
    if (role !== "normal") continue;
    const isDottedMember = prev?.kind === "punct" && prev.text === ".";
    if (tok.kind === "quoted") {
      if (!isDottedMember && !colSet.has(tok.value)) {
        const hint = nearest(tok.value, colNames);
        fail("E-NAME", `${label} references unknown column ${JSON.stringify(tok.value)}.`, {
          ...(hint ? { suggestion: `Did you mean ${JSON.stringify(hint)}?` } : {}),
        });
      }
      continue;
    }
    if (tok.kind === "word") {
      const upper = tok.value.toUpperCase();
      const isFuncCall = next?.kind === "punct" && next.text === "(";
      if (isDottedMember) continue;
      if (colSet.has(tok.value)) continue;
      if (FORBIDDEN_KEY_DDL_KEYWORDS.has(upper)) {
        fail("E-NAME", `${label} expression cannot contain SQL keyword ${JSON.stringify(tok.value)}.`);
      }
      if (isFuncCall) continue;
      if (KEY_EXPR_SQL_KEYWORDS.has(upper)) continue;
      const hint = nearest(tok.value, colNames);
      fail("E-NAME", `${label} references unknown column ${JSON.stringify(tok.value)}.`, {
        ...(hint ? { suggestion: `Did you mean ${JSON.stringify(hint)}?` } : {}),
      });
    }
  }
  return safe;
}

function normalizeKeyList(raw: string | readonly string[] | undefined, colNames: readonly string[], colSet: ReadonlySet<string>, label: string): readonly string[] {
  if (raw === undefined) return F([]);
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : fail("E-TYPE", `${label} must be a column name, SQL expression, or array of key expressions.`);
  return F(list.map((expr) => validateKeyExpr(expr, colNames, colSet, label)));
}

function validateExprColumnRefs(expr: string, colSet: ReadonlySet<string>, colNames: readonly string[], label: string): string {
  const safe = assertSafeSqlFragment(expr, label);
  if (SIMPLE_IDENT_RE.test(safe) && !colSet.has(safe)) {
    const hint = nearest(safe, colNames);
    fail("E-NAME", `${label} references unknown column ${JSON.stringify(safe)}.`, {
      ...(hint ? { suggestion: `Did you mean ${JSON.stringify(hint)}?` } : {}),
    });
  }
  return safe;
}

/**
 * Define a ClickHouse table once as typed schema-as-code (`@chdf/chdf/ddl`, decision 0239, ADR 0243).
 * Returns a frozen `DefinedTable<S, D>` that is a full queryable `Frame<SchemaOfSpec<S>>` (L1, L2)
 * with `.columns`, `.$inferRow`, `.$inferInsert`, `.$inferWire`, `["~standard"]`, `.toDDL()`, `.toTableInfo()`, and `.tableDef`.
 */
export function defineTable<
  const S extends SchemaSpec,
  const D = {},
>(spec: DefineTableSpec<S, D>): DefinedTable<S, D> {
  if (!isPlainObject(spec)) fail("E-TYPE", "defineTable() requires a specification object.");
  const database = userName(spec.database, "defineTable() database");
  const name = userName(spec.name, "defineTable() name");

  if (!isPlainObject(spec.columns)) fail("E-TYPE", "defineTable() requires a columns record.");
  const colEntries = Object.entries(spec.columns);
  if (colEntries.length === 0) fail("E-TYPE", "defineTable() requires at least one column.");

  const colNames: string[] = [];
  const colSpecs: { readonly name: string; readonly typeText: string }[] = [];
  for (const [rawCol, typeSpec] of colEntries) {
    const colName = userName(rawCol, "A column");
    if (!typeSpec || typeof typeSpec !== "object" || !("rt" in typeSpec)) {
      fail("E-TYPE", `Column ${JSON.stringify(colName)} requires a type spec from t.`);
    }
    colNames.push(colName);
    const impl = typeSpec as unknown as TypeSpecImpl;
    colSpecs.push({ name: colName, typeText: typeof impl.text === "string" ? impl.text : impl.rt.text });
  }
  const colSet = new Set(colNames);

  const engine = normalizeTableEngine(spec.engine, colNames, colSet);
  const orderBy = normalizeKeyList(spec.orderBy, colNames, colSet, "orderBy");
  const primaryKey = normalizeKeyList(spec.primaryKey, colNames, colSet, "primaryKey");

  if (engine.name === "Memory") {
    if (orderBy.length > 0) fail("E-TYPE", "Memory engine tables do not support orderBy.");
    if (primaryKey.length > 0) fail("E-TYPE", "Memory engine tables do not support primaryKey.");
    if (spec.partitionBy !== undefined) fail("E-TYPE", "Memory engine tables do not support partitionBy.");
    if (spec.sampleBy !== undefined) fail("E-TYPE", "Memory engine tables do not support sampleBy.");
    if (spec.ttl !== undefined) fail("E-TYPE", "Memory engine tables do not support ttl.");
  } else if (spec.orderBy === undefined) {
    fail("E-TYPE", `${engine.name} requires orderBy (pass [] for ORDER BY tuple()).`);
  }

  const partitionBy = spec.partitionBy !== undefined
    ? validateExprColumnRefs(spec.partitionBy, colSet, colNames, "partitionBy")
    : undefined;
  const sampleBy = spec.sampleBy !== undefined
    ? validateExprColumnRefs(spec.sampleBy, colSet, colNames, "sampleBy")
    : undefined;
  const ttl = spec.ttl !== undefined ? assertSafeSqlFragment(spec.ttl, "ttl") : undefined;

  const codecsByCol = new Map<string, string>();
  if (spec.codecs !== undefined) {
    if (!isPlainObject(spec.codecs)) fail("E-TYPE", "defineTable() codecs must be a plain object.");
    for (const [col, codec] of Object.entries(spec.codecs)) {
      if (codec === undefined) continue;
      const cleanCol = validateColumnRef(col, colNames, colSet, "codecs");
      codecsByCol.set(cleanCol, assertSafeSqlFragment(codec, `codecs[${JSON.stringify(cleanCol)}]`));
    }
  }

  const defaultsByCol = new Map<string, TableColumnDefault>();
  if (spec.defaults !== undefined) {
    if (!isPlainObject(spec.defaults)) fail("E-TYPE", "defineTable() defaults must be a plain object.");
    for (const [col, rawDef] of Object.entries(spec.defaults)) {
      if (rawDef === undefined) continue;
      const cleanCol = validateColumnRef(col, colNames, colSet, "defaults");
      if (typeof rawDef === "string") {
        defaultsByCol.set(cleanCol, F({ kind: "DEFAULT", expression: assertSafeSqlFragment(rawDef, `defaults[${JSON.stringify(cleanCol)}]`) }));
      } else if (isPlainObject(rawDef)) {
        const kind = rawDef["kind"];
        if (kind !== "DEFAULT" && kind !== "MATERIALIZED" && kind !== "ALIAS") {
          fail("E-TYPE", `defaults[${JSON.stringify(cleanCol)}].kind must be "DEFAULT", "MATERIALIZED", or "ALIAS".`);
        }
        defaultsByCol.set(
          cleanCol,
          F({ kind, expression: assertSafeSqlFragment(rawDef["expression"], `defaults[${JSON.stringify(cleanCol)}].expression`) }),
        );
      } else {
        fail("E-TYPE", `defaults[${JSON.stringify(cleanCol)}] must be a string or { kind, expression }.`);
      }
    }
  }

  const commentsByCol = new Map<string, string>();
  if (spec.comments !== undefined) {
    if (!isPlainObject(spec.comments)) fail("E-TYPE", "defineTable() comments must be a plain object.");
    for (const [col, comment] of Object.entries(spec.comments)) {
      if (comment === undefined) continue;
      const cleanCol = validateColumnRef(col, colNames, colSet, "comments");
      if (typeof comment !== "string") fail("E-TYPE", `comments[${JSON.stringify(cleanCol)}] must be a string.`);
      commentsByCol.set(cleanCol, comment);
    }
  }

  const constraints = F(
    (spec.constraints ?? []).map((c, i) => {
      if (!isPlainObject(c)) fail("E-TYPE", `constraints[${i}] must be an object.`);
      const cname = userName(c.name, `constraints[${i}].name`);
      const kind = c.kind ?? "check";
      if (kind !== "check" && kind !== "assume") fail("E-TYPE", `constraints[${i}].kind must be "check" or "assume".`);
      return F({ name: cname, kind, expression: assertSafeSqlFragment(c.expression, `constraints[${i}].expression`) });
    }),
  );

  const indexes = F(
    (spec.indexes ?? []).map((idx, i) => {
      if (!isPlainObject(idx)) fail("E-TYPE", `indexes[${i}] must be an object.`);
      const iname = userName(idx.name, `indexes[${i}].name`);
      const expression = validateExprColumnRefs(idx.expression, colSet, colNames, `indexes[${i}].expression`);
      const type = assertSafeSqlFragment(idx.type, `indexes[${i}].type`);
      if (idx.granularity !== undefined && (!Number.isSafeInteger(idx.granularity) || idx.granularity < 1)) {
        fail("E-TYPE", `indexes[${i}].granularity must be a positive integer.`);
      }
      return F({
        name: iname,
        expression,
        type,
        ...(idx.granularity !== undefined ? { granularity: idx.granularity } : {}),
      });
    }),
  );

  const projections = F(
    (spec.projections ?? []).map((p, i) => {
      if (!isPlainObject(p)) fail("E-TYPE", `projections[${i}] must be an object.`);
      const pname = userName(p.name, `projections[${i}].name`);
      const select = p.select !== undefined ? assertSafeSqlFragment(p.select, `projections[${i}].select`) : undefined;
      const groupBy = p.groupBy !== undefined
        ? F(p.groupBy.map((g) => validateExprColumnRefs(g, colSet, colNames, `projections[${i}].groupBy`)))
        : undefined;
      if (!Array.isArray(p.orderBy)) fail("E-TYPE", `projections[${i}].orderBy must be an array.`);
      const projOrderBy = F(p.orderBy.map((o) => validateExprColumnRefs(o, colSet, colNames, `projections[${i}].orderBy`)));
      return F({
        name: pname,
        ...(select !== undefined ? { select } : {}),
        ...(groupBy !== undefined ? { groupBy } : {}),
        orderBy: projOrderBy,
      });
    }),
  );

  const settings: Record<string, string | number | boolean> = {};
  if (spec.settings !== undefined) {
    if (!isPlainObject(spec.settings)) fail("E-TYPE", "defineTable() settings must be a plain object.");
    for (const [k, v] of Object.entries(spec.settings)) {
      if (FORBIDDEN_SETTING_KEYS.has(k) || !SETTING_KEY_RE.test(k)) {
        fail("E-NAME", `Invalid ClickHouse table setting name ${JSON.stringify(k)}.`);
      }
      sqlSettingValue(v, k);
      settings[k] = v;
    }
  }

  if (spec.tableComment !== undefined && typeof spec.tableComment !== "string") {
    fail("E-TYPE", "defineTable() tableComment must be a string.");
  }

  const normalizedRoles = spec.roles !== undefined ? readRoles(spec.roles) : undefined;

  const tableDef: NormalizedTableDef = F({
    database,
    name,
    columns: F(
      colSpecs.map((c) =>
        F({
          name: c.name,
          typeText: c.typeText,
          ...(codecsByCol.has(c.name) ? { codec: codecsByCol.get(c.name)! } : {}),
          ...(defaultsByCol.has(c.name) ? { default: defaultsByCol.get(c.name)! } : {}),
          ...(commentsByCol.has(c.name) ? { comment: commentsByCol.get(c.name)! } : {}),
        }),
      ),
    ),
    engine,
    orderBy,
    primaryKey: primaryKey.length > 0 ? primaryKey : orderBy,
    ...(partitionBy !== undefined ? { partitionBy } : {}),
    ...(sampleBy !== undefined ? { sampleBy } : {}),
    ...(ttl !== undefined ? { ttl } : {}),
    constraints,
    indexes,
    projections,
    settings: F(settings),
    ...(spec.tableComment !== undefined ? { tableComment: spec.tableComment } : {}),
    ...(normalizedRoles !== undefined ? { roles: normalizedRoles } : {}),
  });

  const base = tableRef(
    database,
    name,
    spec.columns,
    ...(spec.roles !== undefined ? [{ roles: spec.roles }] : []),
  );

  const toDDL = (opts?: ToDdlOptions): string => renderTableDefDdl(tableDef, opts);

  let cachedInfo: TableInfo | undefined;
  const toTableInfo = (): TableInfo => {
    if (cachedInfo) return cachedInfo;
    const ddl = renderTableDefDdl(tableDef, { ifNotExists: true });
    const parsedSnap = fromDdl(ddl, { database, pulledAt: DDL_DEFAULT_PULLED_AT, serverVersion: "schema-as-code" });
    const parsed = parsedSnap.tables[0];
    if (!parsed) fail("E-TYPE", `Failed to construct TableInfo for ${database}.${name}.`);
    const roles: TableRoles = normalizedRoles !== undefined
      ? F({ inferred: parsed.roles.inferred, annotated: normalizedRoles })
      : parsed.roles;
    const info: TableInfo = F({
      ...parsed,
      engine: tableDef.engine.name,
      sortingKey: F(parsed.sortingKey.map(normalizeExprForCompare)),
      primaryKey: F(parsed.primaryKey.map(normalizeExprForCompare)),
      ...(parsed.partitionKey !== undefined ? { partitionKey: normalizeExprForCompare(parsed.partitionKey) } : {}),
      ...(parsed.samplingKey !== undefined ? { samplingKey: normalizeExprForCompare(parsed.samplingKey) } : {}),
      ...(parsed.skipIndexes !== undefined
        ? {
            skipIndexes: F(
              parsed.skipIndexes.map((idx) =>
                F({ ...idx, expression: normalizeExprForCompare(idx.expression) }),
              ),
            ),
          }
        : {}),
      ...(parsed.projections !== undefined
        ? {
            projections: F(
              parsed.projections.map((p) =>
                F({
                  ...p,
                  orderBy: F(p.orderBy.map(normalizeExprForCompare)),
                  ...(p.groupBy !== undefined ? { groupBy: F(p.groupBy.map(normalizeExprForCompare)) } : {}),
                }),
              ),
            ),
          }
        : {}),
      roles,
    });
    TABLE_DEF_BY_INFO.set(info, tableDef);
    cachedInfo = info;
    return info;
  };

  return new DefinedTableFrame(
    base.node,
    base.cols,
    database,
    name,
    spec.columns,
    factsOf(base),
    tableDef,
    toDDL,
    toTableInfo,
  ) as unknown as DefinedTable<S, D>;
}

/**
 * Wrap one or more `DefinedTable` values into a validated `CatalogSnapshot` while retaining
 * full physical DDL metadata (engine parameters, defaults, codecs, TTL, settings) for migrations.
 */
export function snapshotFromTables(
  tables: readonly DefinedTable<any, any>[],
  options: SnapshotFromTablesOptions = {},
): CatalogSnapshot {
  if (!Array.isArray(tables)) fail("E-TYPE", "snapshotFromTables() requires an array of DefinedTable values.");
  const defMap = new Map<string, NormalizedTableDef>();
  const infos: TableInfo[] = tables.map((tbl) => {
    if (!tbl || typeof tbl !== "object" || typeof tbl.toTableInfo !== "function") {
      fail("E-TYPE", "snapshotFromTables() entries must be DefinedTable values returned by defineTable().");
    }
    const info = tbl.toTableInfo();
    defMap.set(tableKey(info.database, info.table), tbl.tableDef);
    return info;
  });
  infos.sort((a, b) => cmpStr(a.database, b.database) || cmpStr(a.table, b.table));
  const frozenTables = F(infos);
  const snap: CatalogSnapshot = F({
    snapshotVersion: "0.5",
    serverVersion: options.serverVersion ?? "schema-as-code",
    pulledAt: options.pulledAt ?? DDL_DEFAULT_PULLED_AT,
    catalogVersion: versionOf(frozenTables),
    tables: frozenTables,
    dictionaries: F([]),
  });
  TABLE_DEFS_BY_SNAPSHOT.set(snap, defMap);
  return snap;
}

function resolveMigrationInput(input: MigrationInput): { readonly snapshot: CatalogSnapshot; readonly defs: ReadonlyMap<string, NormalizedTableDef> } {
  if (Array.isArray(input)) {
    const snapshot = snapshotFromTables(input);
    return { snapshot, defs: TABLE_DEFS_BY_SNAPSHOT.get(snapshot) ?? new Map() };
  }
  const defs = new Map<string, NormalizedTableDef>();
  const snapDefs = TABLE_DEFS_BY_SNAPSHOT.get(input as CatalogSnapshot);
  if (snapDefs) {
    for (const [k, v] of snapDefs.entries()) defs.set(k, v);
  }
  for (const tb of (input as CatalogSnapshot).tables) {
    const attached = TABLE_DEF_BY_INFO.get(tb);
    if (attached && !defs.has(tableKey(tb.database, tb.table))) defs.set(tableKey(tb.database, tb.table), attached);
  }
  return { snapshot: input as CatalogSnapshot, defs };
}

// ---- TableInfo -> CREATE TABLE DDL Rendering ---------------------------------------------------

function renderTableInfoDdl(
  table: TableInfo,
  options: {
    readonly localEngines: boolean;
    readonly ifNotExists: boolean;
    readonly targetDatabase?: string;
    readonly onCluster?: string;
    readonly fallbackEngine: TableEngineName;
    readonly tableDef?: NormalizedTableDef;
  },
): { readonly sql: string; readonly skippedReasons: readonly string[] } {
  const db = options.targetDatabase ?? table.database;
  const skippedReasons: string[] = [];

  if (options.tableDef && !options.localEngines) {
    const effectiveDef: NormalizedTableDef =
      db === options.tableDef.database ? options.tableDef : F({ ...options.tableDef, database: db });
    return {
      sql: renderTableDefDdl(effectiveDef, { ifNotExists: options.ifNotExists, onCluster: options.onCluster }),
      skippedReasons,
    };
  }

  if (options.tableDef && options.localEngines) {
    const effectiveDef: NormalizedTableDef =
      db === options.tableDef.database ? options.tableDef : F({ ...options.tableDef, database: db });
    return {
      sql: renderTableDefDdl(effectiveDef, { ifNotExists: options.ifNotExists, onCluster: options.onCluster }),
      skippedReasons,
    };
  }

  const colSet = new Set(table.columns.map((c) => c.name));
  const body: string[] = table.columns.map((c) => {
    const safeType = assertSafeSqlFragment(c.typeText, `Column ${JSON.stringify(c.name)} type`);
    const parts = [`${quote(c.name)} ${safeType}`];
    if (c.comment !== undefined && c.comment.length > 0) parts.push(`COMMENT ${sqlString(c.comment)}`);
    return parts.join(" ");
  });

  for (const cst of table.constraints ?? []) {
    body.push(`CONSTRAINT ${quote(cst.name)} ${cst.kind === "assume" ? "ASSUME" : "CHECK"} ${wrapConstraintExpr(cst.expression, `Constraint ${cst.name}`)}`);
  }
  for (const idx of table.skipIndexes ?? []) {
    const expr = quoteIfColumn(idx.expression, colSet);
    const gran = formatGranularity(idx.granularity, `Index ${idx.name}`);
    body.push(`INDEX ${quote(idx.name)} ${expr} TYPE ${assertSafeSqlFragment(idx.type, `Index ${idx.name}`)}${gran}`);
  }
  for (const proj of table.projections ?? []) {
    if (proj.groupBy?.length) {
      skippedReasons.push(`${db}.${table.table}: projection ${proj.name} (GROUP BY projection lacks full SELECT expression in CatalogSnapshot)`);
      continue;
    }
    const orderClause = proj.orderBy.length ? ` ORDER BY ${proj.orderBy.map((o) => quoteIfColumn(o, colSet)).join(", ")}` : "";
    body.push(`PROJECTION ${quote(proj.name)} (SELECT *${orderClause})`);
  }

  validateEngineBase(table.engine, `${db}.${table.table}`);
  let engineName = options.localEngines ? mapToLocalEngine(table.engine) : table.engine.trim();
  if (
    options.localEngines &&
    (engineName === "CollapsingMergeTree" || engineName === "VersionedCollapsingMergeTree")
  ) {
    skippedReasons.push(`${db}.${table.table}: mapped ${table.engine} to ${options.fallbackEngine} (sign/version columns absent in CatalogSnapshot)`);
    engineName = options.fallbackEngine;
  }
  const engineBase = validateEngineBase(engineName, `${db}.${table.table}`);
  const cluster = validateOnCluster(options.onCluster);

  const lines: string[] = [
    `CREATE TABLE${options.ifNotExists ? " IF NOT EXISTS" : ""} ${quotedQualifiedTable(db, table.table)}${cluster} (`,
    body.map((item) => `  ${item}`).join(",\n"),
    `)`,
    `ENGINE = ${isMergeTreeFamily(engineBase) ? `${engineBase}()` : engineBase}`,
  ];

  if (isMergeTreeFamily(engineBase)) {
    if (table.partitionKey) lines.push(`PARTITION BY ${quoteIfColumn(table.partitionKey, colSet)}`);
    const primaryDiffers =
      table.primaryKey.length > 0 &&
      (table.primaryKey.length !== table.sortingKey.length || table.primaryKey.some((k, i) => k !== table.sortingKey[i]));
    if (primaryDiffers) lines.push(`PRIMARY KEY ${renderKeyTuple(table.primaryKey, colSet)}`);
    lines.push(`ORDER BY ${renderKeyTuple(table.sortingKey, colSet)}`);
    if (table.samplingKey) lines.push(`SAMPLE BY ${quoteIfColumn(table.samplingKey, colSet)}`);
  }

  if (table.comment !== undefined && table.comment.length > 0) {
    lines.push(`COMMENT ${sqlString(table.comment)}`);
  }
  return { sql: lines.join("\n"), skippedReasons };
}

/**
 * Convert a `CatalogSnapshot` into ordered `CREATE DATABASE IF NOT EXISTS` and
 * `CREATE TABLE IF NOT EXISTS` DDL statements (`@chdf/chdf/ddl`, decision 0239).
 *
 * Maps ClickHouse Cloud and cluster engines (`Shared*`, `Replicated*`, `Distributed`) to local
 * single-node equivalents by default (`localEngines: true`).
 */
export function snapshotToDdl(snapshot: CatalogSnapshot, options: SnapshotToDdlOptions = {}): SnapshotDdlPlan {
  const localEngines = options.localEngines !== false;
  const ifNotExists = options.ifNotExists !== false;
  const fallbackEngine = options.fallbackEngine ?? "MergeTree";
  const dbFilter = options.databases?.length ? new Set(options.databases) : undefined;
  const targetDatabase = options.targetDatabase !== undefined ? userName(options.targetDatabase, "targetDatabase") : undefined;
  const cluster = validateOnCluster(options.onCluster);
  const snapDefs = TABLE_DEFS_BY_SNAPSHOT.get(snapshot);

  const selectedTables = [...snapshot.tables]
    .filter((tb) => !dbFilter || dbFilter.has(tb.database))
    .sort((a, b) => cmpStr(a.database, b.database) || cmpStr(a.table, b.table));

  const databasesSet = new Set<string>();
  const statements: string[] = [];
  const createdTables: string[] = [];
  const skipped: { readonly name: string; readonly reason: string }[] = [];
  const tableStatements: string[] = [];

  for (const tb of selectedTables) {
    const db = targetDatabase ?? tb.database;
    const label = qualifiedTableLabel(db, tb.table);
    if (tb.isView || VIEW_ENGINES.has(tb.engine)) {
      skipped.push({
        name: label,
        reason: `Skipped ${tb.viewKind ?? tb.engine} (view SELECT body is not stored in CatalogSnapshot).`,
      });
      continue;
    }
    if (tb.engine === "Dictionary") {
      skipped.push({
        name: label,
        reason: "Skipped dictionary table stub (SOURCE/LAYOUT/LIFETIME DDL is not stored in CatalogSnapshot).",
      });
      continue;
    }
    databasesSet.add(db);
    const attachedDef = TABLE_DEF_BY_INFO.get(tb) ?? snapDefs?.get(tableKey(tb.database, tb.table));
    const rendered = renderTableInfoDdl(tb, {
      localEngines,
      ifNotExists,
      targetDatabase,
      onCluster: options.onCluster,
      fallbackEngine,
      tableDef: attachedDef,
    });
    for (const reason of rendered.skippedReasons) {
      skipped.push({ name: label, reason });
    }
    tableStatements.push(rendered.sql);
    createdTables.push(label);
  }

  const dictionaries: string[] = [];
  for (const dict of [...(snapshot.dictionaries ?? [])].sort((a, b) => cmpStr(a.database, b.database) || cmpStr(a.name, b.name))) {
    if (dbFilter && !dbFilter.has(dict.database)) continue;
    const db = targetDatabase ?? dict.database;
    const label = qualifiedTableLabel(db, dict.name);
    dictionaries.push(label);
    skipped.push({
      name: label,
      reason: "Skipped dictionary (SOURCE/LAYOUT/LIFETIME DDL is not stored in CatalogSnapshot).",
    });
  }

  const databases = [...databasesSet].sort(cmpStr);
  for (const db of databases) {
    statements.push(`CREATE DATABASE${ifNotExists ? " IF NOT EXISTS" : ""} ${quote(db)}${cluster}`);
  }
  statements.push(...tableStatements);

  const sql = statements.length > 0 ? `${statements.join(";\n\n")};\n` : "";
  return F({
    statements: F(statements),
    sql,
    databases: F(databases),
    tables: F(createdTables),
    dictionaries: F(dictionaries),
    skipped: F(skipped.map((s) => F(s))),
  });
}

// ---- Type Widening Analysis & planMigration() --------------------------------------------------

function stableValue(v: unknown): string {
  if (v === undefined || v === null) return "null";
  if (typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableValue).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => cmpStr(a, b));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${stableValue(val)}`).join(",")}}`;
}

function isSafeWidening(fromType: ChDtype, toType: ChDtype): boolean {
  if (stableValue(fromType) === stableValue(toType)) return true;

  // Transparent LowCardinality wrapper add/remove.
  if (toType.kind === "lowCardinality") return isSafeWidening(fromType, toType.inner);
  if (fromType.kind === "lowCardinality") return isSafeWidening(fromType.inner, toType);

  // Widening T -> Nullable(T) or Nullable(wider T).
  if (toType.kind === "nullable") {
    return fromType.kind === "nullable"
      ? isSafeWidening(fromType.inner, toType.inner)
      : isSafeWidening(fromType, toType.inner);
  }
  // Narrowing Nullable(T) -> T is destructive.
  if (fromType.kind === "nullable") return false;

  if (fromType.kind === "int" && toType.kind === "int") {
    return fromType.signed === toType.signed && toType.bits >= fromType.bits;
  }
  if (fromType.kind === "float" && toType.kind === "float") {
    return toType.bits >= fromType.bits;
  }
  if (fromType.kind === "decimal" && toType.kind === "decimal") {
    return fromType.scale === toType.scale && toType.precision >= fromType.precision;
  }
  if (fromType.kind === "date" && toType.kind === "date") {
    return toType.wide || !fromType.wide;
  }
  if (fromType.kind === "datetime" && toType.kind === "datetime64") {
    return (fromType.timezone ?? "") === (toType.timezone ?? "");
  }
  if (fromType.kind === "datetime64" && toType.kind === "datetime64") {
    return toType.precision >= fromType.precision && (fromType.timezone ?? "") === (toType.timezone ?? "");
  }
  if (fromType.kind === "enum" && toType.kind === "enum") {
    if (fromType.bits !== toType.bits || toType.members.length < fromType.members.length) return false;
    const toByLabel = new Map<string, number>();
    const toByCode = new Map<number, string>();
    for (const [label, code] of toType.members) {
      if (toByLabel.has(label) || toByCode.has(code)) return false;
      toByLabel.set(label, code);
      toByCode.set(code, label);
    }
    return fromType.members.every(([label, code]) => toByLabel.get(label) === code && toByCode.get(code) === label);
  }
  if (fromType.kind === "array" && toType.kind === "array") {
    return isSafeWidening(fromType.item, toType.item);
  }
  if (fromType.kind === "map" && toType.kind === "map") {
    return stableValue(fromType.key) === stableValue(toType.key) && isSafeWidening(fromType.value, toType.value);
  }
  if (fromType.kind === "tuple" && toType.kind === "tuple") {
    return (
      fromType.elements.length === toType.elements.length &&
      fromType.elements.every(
        (el, i) => el.name === toType.elements[i]!.name && isSafeWidening(el.dtype, toType.elements[i]!.dtype),
      )
    );
  }
  return false;
}

function becomesNullable(fromType: ChDtype, toType: ChDtype): boolean {
  const unwrapLc = (d: ChDtype): ChDtype => (d.kind === "lowCardinality" ? unwrapLc(d.inner) : d);
  return unwrapLc(fromType).kind !== "nullable" && unwrapLc(toType).kind === "nullable";
}

function renderColumnAlterDef(col: ColumnInfo, defCol?: NormalizedTableDef["columns"][number]): string {
  if (defCol) return renderColumnDefinition(defCol);
  const safeType = assertSafeSqlFragment(col.typeText, `Column ${JSON.stringify(col.name)} type`);
  const parts = [`${quote(col.name)} ${safeType}`];
  if (col.comment !== undefined && col.comment.length > 0) parts.push(`COMMENT ${sqlString(col.comment)}`);
  return parts.join(" ");
}

function filterSnapshotByDatabases(snapshot: CatalogSnapshot, dbFilter: ReadonlySet<string> | undefined): CatalogSnapshot {
  if (!dbFilter) return snapshot;
  return F({
    ...snapshot,
    tables: F(snapshot.tables.filter((t) => dbFilter.has(t.database))),
    dictionaries: F((snapshot.dictionaries ?? []).filter((d) => dbFilter.has(d.database))),
  });
}

/**
 * Generate a deterministic, L8-quoted migration plan between two `CatalogSnapshot`s or
 * `DefinedTable[]` arrays (`@chdf/chdf/ddl`, decision 0239).
 *
 * Destructive statements (`DROP TABLE`, `DROP COLUMN`, `DROP INDEX`, `DROP PROJECTION`,
 * `DROP CONSTRAINT`, narrowing `MODIFY COLUMN`) are blocked in `plan.blocked` unless
 * `allowDestructive: true`.
 */
export function planMigration(
  prevInput: MigrationInput,
  nextInput: MigrationInput,
  options: PlanMigrationOptions = {},
): MigrationPlan {
  const allowDestructive = options.allowDestructive === true;
  const ifNotExists = options.ifNotExists !== false;
  const localEngines = options.localEngines === true;
  const cluster = validateOnCluster(options.onCluster);
  const dbFilter = options.databases?.length ? new Set(options.databases) : undefined;

  const prevResolved = resolveMigrationInput(prevInput);
  const nextResolved = resolveMigrationInput(nextInput);
  const prevSnap = filterSnapshotByDatabases(prevResolved.snapshot, dbFilter);
  const nextSnap = filterSnapshotByDatabases(nextResolved.snapshot, dbFilter);
  const diff = diffCatalogs(prevSnap, nextSnap);

  const prevTables = new Map(prevSnap.tables.map((t) => [qualifiedTableLabel(t.database, t.table), t]));
  const nextTables = new Map(nextSnap.tables.map((t) => [qualifiedTableLabel(t.database, t.table), t]));
  const prevDbs = new Set(prevSnap.tables.map((t) => t.database));

  const createDbOps: MigrationStatement[] = [];
  const createTableOps: MigrationStatement[] = [];
  const addColOps: MigrationStatement[] = [];
  const modifyColOps: MigrationStatement[] = [];
  const addMetaOps: MigrationStatement[] = [];
  const dropMetaOps: MigrationStatement[] = [];
  const narrowColOps: MigrationStatement[] = [];
  const dropColOps: MigrationStatement[] = [];
  const dropTableOps: MigrationStatement[] = [];
  const blocked: MigrationAdvisory[] = [];
  const advisories: MigrationAdvisory[] = [];

  const createdDbs = new Set<string>();
  const ensureDb = (db: string): void => {
    if (!prevDbs.has(db) && !createdDbs.has(db)) {
      createdDbs.add(db);
      createDbOps.push(
        F({
          kind: "create_database",
          target: db,
          sql: `CREATE DATABASE${ifNotExists ? " IF NOT EXISTS" : ""} ${quote(db)}${cluster}`,
          destructive: false,
        }),
      );
    }
  };

  for (const key of diff.addedTables) {
    const tb = nextTables.get(key);
    if (!tb) continue;
    if (tb.isView || VIEW_ENGINES.has(tb.engine)) {
      advisories.push(F({ kind: "view_change", target: key, reason: `Added view ${key} (view SELECT body is not stored in CatalogSnapshot).` }));
      continue;
    }
    if (tb.engine === "Dictionary") {
      advisories.push(F({ kind: "dictionary_change", target: key, reason: `Added dictionary ${key} (SOURCE/LAYOUT/LIFETIME DDL is not stored in CatalogSnapshot).` }));
      continue;
    }
    ensureDb(tb.database);
    const def = nextResolved.defs.get(tableKey(tb.database, tb.table));
    const rendered = renderTableInfoDdl(tb, {
      localEngines,
      ifNotExists,
      onCluster: options.onCluster,
      fallbackEngine: "MergeTree",
      tableDef: def,
    });
    createTableOps.push(F({ kind: "create_table", target: key, sql: rendered.sql, destructive: false }));
    for (const reason of rendered.skippedReasons) {
      advisories.push(F({ kind: "view_change", target: key, reason }));
    }
  }

  for (const key of diff.removedTables) {
    const tb = prevTables.get(key);
    if (!tb) continue;
    const isView = Boolean(tb.isView || VIEW_ENGINES.has(tb.engine));
    const dropSql = `DROP ${isView ? "VIEW" : "TABLE"} IF EXISTS ${quotedQualifiedTable(tb.database, tb.table)}${cluster}`;
    if (allowDestructive) {
      dropTableOps.push(F({ kind: "drop_table", target: key, sql: dropSql, destructive: true }));
    } else {
      blocked.push(
        F({
          kind: "drop_table",
          target: key,
          reason: `Removing ${isView ? "view" : "table"} ${key} is destructive; pass allowDestructive: true to emit DROP.`,
          sql: dropSql,
        }),
      );
    }
  }

  const allTableKeys = [...new Set([...prevTables.keys(), ...nextTables.keys()])].sort(cmpStr);
  for (const key of allTableKeys) {
    const ta = prevTables.get(key);
    const tb = nextTables.get(key);
    if (!ta || !tb) continue;
    if (tb.isView || VIEW_ENGINES.has(tb.engine) || ta.isView || VIEW_ENGINES.has(ta.engine)) {
      if (stableValue(ta) !== stableValue(tb)) {
        advisories.push(F({ kind: "view_change", target: key, reason: `View ${key} metadata changed (recreate view manually).` }));
      }
      continue;
    }

    const qtbl = quotedQualifiedTable(tb.database, tb.table);
    const defA = prevResolved.defs.get(tableKey(ta.database, ta.table));
    const defB = nextResolved.defs.get(tableKey(tb.database, tb.table));
    const defColsA = new Map((defA?.columns ?? []).map((c) => [c.name, c]));
    const defColsB = new Map((defB?.columns ?? []).map((c) => [c.name, c]));

    const normEngineA = localEngines ? mapToLocalEngine(ta.engine) : ta.engine;
    const normEngineB = localEngines ? mapToLocalEngine(tb.engine) : tb.engine;
    if (normEngineA !== normEngineB) {
      advisories.push(
        F({
          kind: "engine_change",
          target: key,
          reason: `Engine changed from ${ta.engine} to ${tb.engine} (requires table rebuild; cannot ALTER in place).`,
        }),
      );
    }
    if (stableValue(normalizeKeyListForCompare(ta.sortingKey)) !== stableValue(normalizeKeyListForCompare(tb.sortingKey))) {
      advisories.push(
        F({
          kind: "sorting_key_change",
          target: key,
          reason: `ORDER BY changed from (${ta.sortingKey.join(", ")}) to (${tb.sortingKey.join(", ")}) (requires table rebuild).`,
        }),
      );
    }
    if (stableValue(normalizeKeyListForCompare(ta.primaryKey)) !== stableValue(normalizeKeyListForCompare(tb.primaryKey))) {
      advisories.push(
        F({
          kind: "primary_key_change",
          target: key,
          reason: `PRIMARY KEY changed from (${ta.primaryKey.join(", ")}) to (${tb.primaryKey.join(", ")}) (requires table rebuild).`,
        }),
      );
    }
    if (
      stableValue(normalizeKeyListForCompare(ta.partitionKey ? [ta.partitionKey] : [])) !==
      stableValue(normalizeKeyListForCompare(tb.partitionKey ? [tb.partitionKey] : []))
    ) {
      advisories.push(
        F({
          kind: "partition_key_change",
          target: key,
          reason: `PARTITION BY changed from ${ta.partitionKey ?? "(none)"} to ${tb.partitionKey ?? "(none)"} (requires table rebuild).`,
        }),
      );
    }
    if (normalizeExprForCompare(ta.samplingKey ?? "") !== normalizeExprForCompare(tb.samplingKey ?? "")) {
      advisories.push(
        F({
          kind: "sampling_key_change",
          target: key,
          reason: `SAMPLE BY changed from ${ta.samplingKey ?? "(none)"} to ${tb.samplingKey ?? "(none)"} (requires table rebuild).`,
        }),
      );
    }

    const colsA = new Map(ta.columns.map((c) => [c.name, c]));
    const colsB = new Map(tb.columns.map((c) => [c.name, c]));

    for (const cb of tb.columns) {
      if (!colsA.has(cb.name)) {
        addColOps.push(
          F({
            kind: "add_column",
            target: `${key}.${cb.name}`,
            sql: `ALTER TABLE ${qtbl}${cluster} ADD COLUMN ${renderColumnAlterDef(cb, defColsB.get(cb.name))}`,
            destructive: false,
          }),
        );
      }
    }

    for (const ca of [...ta.columns].sort((x, y) => cmpStr(x.name, y.name))) {
      const cb = colsB.get(ca.name);
      if (!cb) {
        const dropSql = `ALTER TABLE ${qtbl}${cluster} DROP COLUMN IF EXISTS ${quote(ca.name)}`;
        if (allowDestructive) {
          dropColOps.push(F({ kind: "drop_column", target: `${key}.${ca.name}`, sql: dropSql, destructive: true }));
        } else {
          blocked.push(
            F({
              kind: "drop_column",
              target: `${key}.${ca.name}`,
              reason: `Dropping column ${key}.${ca.name} (${ca.typeText}) is destructive; pass allowDestructive: true to emit DROP COLUMN.`,
              sql: dropSql,
            }),
          );
        }
        continue;
      }

      const dA = defColsA.get(ca.name);
      const dB = defColsB.get(cb.name);
      const typeChanged = ca.typeText !== cb.typeText;
      const commentChanged = (ca.comment ?? "") !== (cb.comment ?? "");
      const defaultChanged = stableValue(dA?.default) !== stableValue(dB?.default);
      const codecChanged = (dA?.codec ?? "") !== (dB?.codec ?? "");
      if (!typeChanged && !commentChanged && !defaultChanged && !codecChanged) continue;

      const removedDefault = dA?.default !== undefined && dB?.default === undefined;
      const removedCodec = (dA?.codec ?? "").length > 0 && (dB?.codec ?? "").length === 0;
      const removedComment = (ca.comment ?? "").length > 0 && (cb.comment ?? "").length === 0;
      const needsModify =
        typeChanged ||
        (defaultChanged && !removedDefault) ||
        (codecChanged && !removedCodec) ||
        (commentChanged && !removedComment);

      let typeBlocked = false;
      if (needsModify) {
        const modifySql = `ALTER TABLE ${qtbl}${cluster} MODIFY COLUMN ${renderColumnAlterDef(cb, dB)}`;
        if (typeChanged) {
          const dtypeA = ca.dtype ?? parseDtype(ca.typeText);
          const dtypeB = cb.dtype ?? parseDtype(cb.typeText);
          const inKey = ca.keys.sorting || ca.keys.primary || tb.sortingKey.map(normalizeExprForCompare).includes(cb.name) || tb.primaryKey.map(normalizeExprForCompare).includes(cb.name);
          const safe = isSafeWidening(dtypeA, dtypeB) && !(inKey && becomesNullable(dtypeA, dtypeB));
          if (safe) {
            modifyColOps.push(F({ kind: "modify_column", target: `${key}.${cb.name}`, sql: modifySql, destructive: false }));
          } else if (allowDestructive) {
            narrowColOps.push(F({ kind: "modify_column_narrowing", target: `${key}.${cb.name}`, sql: modifySql, destructive: true }));
          } else {
            typeBlocked = true;
            const reason = inKey && becomesNullable(dtypeA, dtypeB)
              ? `Changing key column ${key}.${cb.name} to Nullable requires table rebuild or allow_nullable_key.`
              : `Changing column ${key}.${cb.name} from ${ca.typeText} to ${cb.typeText} may narrow or lose data; pass allowDestructive: true to emit MODIFY COLUMN.`;
            blocked.push(F({ kind: "narrowing_column", target: `${key}.${cb.name}`, reason, sql: modifySql }));
          }
        } else {
          modifyColOps.push(F({ kind: "modify_column", target: `${key}.${cb.name}`, sql: modifySql, destructive: false }));
        }
      }
      if (!typeBlocked) {
        if (removedDefault) {
          modifyColOps.push(
            F({
              kind: "modify_column",
              target: `${key}.${cb.name}`,
              sql: `ALTER TABLE ${qtbl}${cluster} MODIFY COLUMN ${quote(cb.name)} REMOVE ${dA!.default!.kind}`,
              destructive: false,
            }),
          );
        }
        if (removedCodec) {
          modifyColOps.push(
            F({
              kind: "modify_column",
              target: `${key}.${cb.name}`,
              sql: `ALTER TABLE ${qtbl}${cluster} MODIFY COLUMN ${quote(cb.name)} REMOVE CODEC`,
              destructive: false,
            }),
          );
        }
        if (removedComment) {
          modifyColOps.push(
            F({
              kind: "modify_column",
              target: `${key}.${cb.name}`,
              sql: `ALTER TABLE ${qtbl}${cluster} MODIFY COLUMN ${quote(cb.name)} REMOVE COMMENT`,
              destructive: false,
            }),
          );
        }
      }
    }

    const colSetB = new Set(tb.columns.map((c) => c.name));

    // Constraints
    const cA = new Map((ta.constraints ?? []).map((c) => [c.name, c]));
    const cB = new Map((tb.constraints ?? []).map((c) => [c.name, c]));
    const normConstraint = (c: { readonly name: string; readonly kind: string; readonly expression: string }) => ({
      name: c.name,
      kind: c.kind,
      expression: stripOuterParensIfBalanced(normalizeExprForCompare(c.expression)),
    });
    for (const [name, cst] of [...cB.entries()].sort(([a], [b]) => cmpStr(a, b))) {
      const prev = cA.get(name);
      if (prev && stableValue(normConstraint(prev)) === stableValue(normConstraint(cst))) continue;
      if (prev) {
        const dropSql = `ALTER TABLE ${qtbl}${cluster} DROP CONSTRAINT IF EXISTS ${quote(name)}`;
        if (allowDestructive) {
          dropMetaOps.push(F({ kind: "drop_constraint", target: `${key}.${name}`, sql: dropSql, destructive: true }));
        } else {
          blocked.push(
            F({
              kind: "drop_constraint",
              target: `${key}.${name}`,
              reason: `Replacing constraint ${key}.${name} requires dropping the previous definition; pass allowDestructive: true.`,
              sql: dropSql,
            }),
          );
          continue;
        }
      }
      addMetaOps.push(
        F({
          kind: "add_constraint",
          target: `${key}.${name}`,
          sql: `ALTER TABLE ${qtbl}${cluster} ADD CONSTRAINT ${quote(name)} ${cst.kind === "assume" ? "ASSUME" : "CHECK"} ${wrapConstraintExpr(cst.expression, `Constraint ${name}`)}`,
          destructive: false,
        }),
      );
    }
    for (const name of [...cA.keys()].sort(cmpStr)) {
      if (cB.has(name)) continue;
      const dropSql = `ALTER TABLE ${qtbl}${cluster} DROP CONSTRAINT IF EXISTS ${quote(name)}`;
      if (allowDestructive) {
        dropMetaOps.push(F({ kind: "drop_constraint", target: `${key}.${name}`, sql: dropSql, destructive: true }));
      } else {
        blocked.push(F({ kind: "drop_constraint", target: `${key}.${name}`, reason: `Dropping constraint ${key}.${name} requires allowDestructive: true.`, sql: dropSql }));
      }
    }

    // Skip Indexes
    const iA = new Map<string, SkipIndexInfo>((ta.skipIndexes ?? []).map((idx) => [idx.name, idx]));
    const iB = new Map<string, SkipIndexInfo>((tb.skipIndexes ?? []).map((idx) => [idx.name, idx]));
    const normIndex = (idx: SkipIndexInfo) => ({
      name: idx.name,
      expression: normalizeExprForCompare(idx.expression),
      type: idx.type.trim(),
      granularity: idx.granularity,
    });
    for (const [name, idx] of [...iB.entries()].sort(([a], [b]) => cmpStr(a, b))) {
      const gran = formatGranularity(idx.granularity, `Index ${name}`);
      const prev = iA.get(name);
      if (prev && stableValue(normIndex(prev)) === stableValue(normIndex(idx))) continue;
      if (prev) {
        const dropSql = `ALTER TABLE ${qtbl}${cluster} DROP INDEX IF EXISTS ${quote(name)}`;
        if (allowDestructive) {
          dropMetaOps.push(F({ kind: "drop_index", target: `${key}.${name}`, sql: dropSql, destructive: true }));
        } else {
          blocked.push(
            F({
              kind: "drop_index",
              target: `${key}.${name}`,
              reason: `Replacing skip index ${key}.${name} requires dropping the previous definition; pass allowDestructive: true.`,
              sql: dropSql,
            }),
          );
          continue;
        }
      }
      addMetaOps.push(
        F({
          kind: "add_index",
          target: `${key}.${name}`,
          sql: `ALTER TABLE ${qtbl}${cluster} ADD INDEX ${quote(name)} ${quoteIfColumn(idx.expression, colSetB)} TYPE ${assertSafeSqlFragment(idx.type, `Index ${name}`)}${gran}`,
          destructive: false,
        }),
      );
    }
    for (const name of [...iA.keys()].sort(cmpStr)) {
      if (iB.has(name)) continue;
      const dropSql = `ALTER TABLE ${qtbl}${cluster} DROP INDEX IF EXISTS ${quote(name)}`;
      if (allowDestructive) {
        dropMetaOps.push(F({ kind: "drop_index", target: `${key}.${name}`, sql: dropSql, destructive: true }));
      } else {
        blocked.push(F({ kind: "drop_index", target: `${key}.${name}`, reason: `Dropping skip index ${key}.${name} requires allowDestructive: true.`, sql: dropSql }));
      }
    }

    // Projections
    const pA = new Map<string, ProjectionInfo>((ta.projections ?? []).map((p) => [p.name, p]));
    const pB = new Map<string, ProjectionInfo>((tb.projections ?? []).map((p) => [p.name, p]));
    const defProjB = new Map((defB?.projections ?? []).map((p) => [p.name, p]));
    const normProj = (p: ProjectionInfo) => ({
      name: p.name,
      orderBy: p.orderBy.map(normalizeExprForCompare),
      groupBy: p.groupBy?.map(normalizeExprForCompare),
    });
    for (const [name, proj] of [...pB.entries()].sort(([a], [b]) => cmpStr(a, b))) {
      const prev = pA.get(name);
      if (prev && stableValue(normProj(prev)) === stableValue(normProj(proj))) continue;
      const fullProj = defProjB.get(name);
      if (proj.groupBy?.length && !fullProj) {
        advisories.push(
          F({
            kind: "view_change",
            target: `${key}.${name}`,
            reason: `Projection ${key}.${name} has GROUP BY without a SELECT list in CatalogSnapshot.`,
          }),
        );
        continue;
      }
      if (prev) {
        const dropSql = `ALTER TABLE ${qtbl}${cluster} DROP PROJECTION IF EXISTS ${quote(name)}`;
        if (allowDestructive) {
          dropMetaOps.push(F({ kind: "drop_projection", target: `${key}.${name}`, sql: dropSql, destructive: true }));
        } else {
          blocked.push(
            F({
              kind: "drop_projection",
              target: `${key}.${name}`,
              reason: `Replacing projection ${key}.${name} requires dropping the previous definition; pass allowDestructive: true.`,
              sql: dropSql,
            }),
          );
          continue;
        }
      }
      const clauses = [`SELECT ${fullProj?.select ?? "*"}`];
      if (fullProj?.groupBy?.length) clauses.push(`GROUP BY ${fullProj.groupBy.map((g) => quoteIfColumn(g, colSetB)).join(", ")}`);
      const ob = fullProj?.orderBy ?? proj.orderBy;
      if (ob.length) clauses.push(`ORDER BY ${ob.map((o) => quoteIfColumn(o, colSetB)).join(", ")}`);
      addMetaOps.push(
        F({
          kind: "add_projection",
          target: `${key}.${name}`,
          sql: `ALTER TABLE ${qtbl}${cluster} ADD PROJECTION ${quote(name)} (${clauses.join(" ")})`,
          destructive: false,
        }),
      );
    }
    for (const name of [...pA.keys()].sort(cmpStr)) {
      if (pB.has(name)) continue;
      const dropSql = `ALTER TABLE ${qtbl}${cluster} DROP PROJECTION IF EXISTS ${quote(name)}`;
      if (allowDestructive) {
        dropMetaOps.push(F({ kind: "drop_projection", target: `${key}.${name}`, sql: dropSql, destructive: true }));
      } else {
        blocked.push(F({ kind: "drop_projection", target: `${key}.${name}`, reason: `Dropping projection ${key}.${name} requires allowDestructive: true.`, sql: dropSql }));
      }
    }
  }

  for (const d of diff.addedDictionaries) {
    advisories.push(F({ kind: "dictionary_change", target: d, reason: `Added dictionary ${d} (manage dictionary DDL explicitly).` }));
  }
  for (const d of diff.removedDictionaries) {
    advisories.push(F({ kind: "dictionary_change", target: d, reason: `Removed dictionary ${d} (manage dictionary DDL explicitly).` }));
  }
  for (const d of diff.changedDictionaries) {
    advisories.push(F({ kind: "dictionary_change", target: d, reason: `Changed dictionary ${d} (manage dictionary DDL explicitly).` }));
  }

  const operations = F([
    ...createDbOps,
    ...createTableOps,
    ...addColOps,
    ...modifyColOps,
    ...dropMetaOps,
    ...addMetaOps,
    ...narrowColOps,
    ...dropColOps,
    ...dropTableOps,
  ]);
  const statements = F(operations.map((op) => op.sql));
  const sql = statements.length > 0 ? `${statements.join(";\n\n")};\n` : "";
  const hasDestructive = operations.some((op) => op.destructive) || blocked.length > 0;
  const hasChanges = operations.length > 0 || blocked.length > 0 || advisories.length > 0;

  return F({
    fromVersion: diff.fromVersion,
    toVersion: diff.toVersion,
    statements,
    operations,
    blocked: F(blocked),
    advisories: F(advisories),
    sql,
    hasChanges,
    hasDestructive,
    diff,
  });
}

// ---- DDL Execution & seedCatalog() -------------------------------------------------------------

function isTransportLike(v: unknown): v is Transport & { exec?(sql: string): Promise<unknown> } {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as { execute?: unknown }).execute === "function" &&
    typeof (v as { probe?: unknown }).probe === "function"
  );
}

async function runViaTransport(transport: Transport & { exec?(sql: string): Promise<unknown> }, sql: string): Promise<void> {
  if (typeof transport.exec === "function") {
    await transport.exec(sql);
    return;
  }
  const trimmed = sql.replace(/;\s*$/, "");
  const wireSql = /\bFORMAT\s+\w+\s*$/i.test(trimmed) ? trimmed : `${trimmed}\nFORMAT Null`;
  const resp = await transport.execute({
    queryId: randomQueryId("chdf-ddl"),
    small: true,
    query: {
      sql: trimmed,
      wireSql,
      params: [],
      unbound: [],
      schema: [],
      codec: "row_binary",
      settings: [],
      planHash: "ddl",
      compilerVersion: COMPILER_VERSION,
      irVersion: "0.5",
      roles: { roles: {}, dropped: [], folded: false },
      ledger: [],
      advisories: [],
      checks: [],
      map: [],
      sourceMap: [],
      explain: "",
      format: () => trimmed,
    } as never,
  });
  for await (const _chunk of resp.batches) {
    // Drain empty FORMAT Null response so HTTP connections return cleanly to keep-alive pool.
  }
}

function resolveDdlRunner(conn: unknown): (sql: string) => Promise<void> {
  if (conn === null || typeof conn !== "object") {
    fail("E-CAPABILITY", "seedCatalog() requires a connection with exec(), a registered Transport, or a chdb Session.");
  }
  const transport = isTransportLike(conn) ? conn : connectionTransport(conn);
  if (transport) {
    return (sql: string) => runViaTransport(transport as Transport & { exec?(sql: string): Promise<unknown> }, sql);
  }
  const obj = conn as DdlExecutable;
  if (typeof obj.exec === "function") {
    return async (sql: string) => {
      await obj.exec!(sql);
    };
  }
  if (typeof obj.queryAsync === "function") {
    return async (sql: string) => {
      await obj.queryAsync!(sql, { format: "Null" });
    };
  }
  if (typeof obj.query === "function") {
    return async (sql: string) => {
      await obj.query!(sql, "Null");
    };
  }
  return fail("E-CAPABILITY", "seedCatalog() requires a connection with exec(), a registered Transport, or a chdb Session.");
}

/**
 * Execute an ordered list of DDL statements sequentially against any `chdf` connection,
 * `LocalConnection`, `Transport`, or `chdb` `Session` (`@chdf/chdf/ddl`, decision 0239).
 */
export async function executeDdlStatements(conn: unknown, statements: readonly string[]): Promise<number> {
  if (statements.length === 0) return 0;
  const runSql = resolveDdlRunner(conn);
  let executed = 0;
  for (const stmt of statements) {
    const clean = stmt.trim();
    if (!clean) continue;
    await runSql(clean);
    executed++;
  }
  return executed;
}

/**
 * Stand up empty schema-identical databases and tables from a `CatalogSnapshot` against any
 * `LocalConnection`, `Connection`, `Transport`, or `chdb` `Session` (`@chdf/chdf/ddl`, decision 0239).
 */
export async function seedCatalog(
  conn: unknown,
  snapshot: CatalogSnapshot,
  options: SeedCatalogOptions = {},
): Promise<SeedCatalogResult> {
  const plan = snapshotToDdl(snapshot, options);
  if (options.dryRun === true) {
    return F({
      statements: plan.statements,
      executed: 0,
      databases: plan.databases,
      tables: plan.tables,
      dictionaries: plan.dictionaries,
      skipped: plan.skipped,
    });
  }
  const executed = await executeDdlStatements(conn, plan.statements);
  return F({
    statements: plan.statements,
    executed,
    databases: plan.databases,
    tables: plan.tables,
    dictionaries: plan.dictionaries,
    skipped: plan.skipped,
  });
}
