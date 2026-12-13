// ClickHouse `system.*` operational diagnostics pack (`@chdf/chdf/packs/ops`, §3.2, §5.6; #424, decision 0140).
//
// Pure functions expanding eagerly to core chdf Expr, Agg, Roles, and Frame nodes over
// standard ClickHouse operational tables (`system.query_log`, `system.parts`, `system.columns`,
// `system.parts_columns`, `system.mutations`, `system.merges`):
// - Query log hotspot & latency rollups (`queryLogSummary`, grouping by `normalized_query_hash`, extracted `chdf_plan_hash`, or `user`)
// - Slow / heavy query detection (`slowQueries`)
// - Low-selectivity full-scan detection (`fullScanQueries`)
// - MergeTree active part health & part-explosion warnings (`partHealth`)
// - Column storage & compression efficiency with table share via `.over()` (`columnCompression`)
// - Active / failing / stuck mutations (`stuckMutations`)
// - Active background merges & mutation merges (`activeMerges`)
//
// For multi-node / ClickHouse Cloud deployments, wrap `system.query_log` with `clusterAllReplicas`:
//   `conn.query(sql\`SELECT * FROM clusterAllReplicas('default', system.query_log)\`).pipe(ops.queryLogSummary({ window: "1h" }))`
// (`initialOnly` defaults to `true` when `is_initial_query` is present so distributed queries aren't double-counted).
//
// Zero runtime dependencies, zero prototype patching, zero custom IR nodes, and zero `fn.*` escape hatches:
// every plan produced by `@chdf/chdf/packs/ops` round-trips through `loadPlan(..., { mode: "safe" })`.

import type * as C from "../../spec/contracts.ts";
import type {
  AnyFrame,
  DynamicSchema,
  Expr,
  FixedDurationInput,
  Frame,
  FrameFn,
  FrameRoles,
  Measure,
  Schema,
  TBool,
  TypeSpecs,
} from "../../spec/contracts.ts";
import { ident } from "../classify.ts";
import { fail } from "../errors.ts";
import { ago as agoImpl, ascSpec, count as countImpl, descSpec, literal, now as nowImpl, relativeDate, when as whenImpl, zoneOf } from "../expr.ts";
import type { Col } from "../sql.ts";
import { takes } from "../takes.ts";
import { t as tImpl } from "../types.ts";
import type { RType } from "../types.ts";
import { fixedDuration } from "../value.ts";
import { requireCol, requireFrame } from "./_cols.ts";

const t = tImpl as unknown as TypeSpecs;
const count = countImpl as unknown as typeof C.count;
const lit = literal as unknown as typeof C.lit;
const when = whenImpl as unknown as typeof C.when;
const asc = ascSpec as unknown as typeof C.asc;
const desc = descSpec as unknown as typeof C.desc;
const ago = agoImpl as unknown as typeof C.ago;
const now = nowImpl as unknown as typeof C.now;
const DAY_NS = 86_400_000_000_000n;
const HOUR_NS = 3_600_000_000_000n;

// ---------------------------------------------------------------------------
// Public Types & Options Interfaces
// ---------------------------------------------------------------------------

/** Cost metric used to rank grouped `system.query_log` hotspots in `queryLogSummary()`. */
export type QueryLogSortMetric =
  | "total_duration_ms"
  | "total_read_bytes"
  | "total_read_rows"
  | "executions"
  | "p95_ms"
  | "peak_memory_bytes";

export interface QueryLogSummaryOptions {
  /** Optional relative lookback window (e.g. `"1h"`, `"24h"`, `"7d"`) applied to `event_time >= ago(window)` (and `event_date` primary-key pruning when present). */
  readonly window?: FixedDurationInput;
  /** Restrict to chdf-issued queries whose `log_comment` starts with `"chdf:"` (default `false`). */
  readonly chdfOnly?: boolean;
  /** Grouping preset (`"hash"` -> `normalized_query_hash`, `"chdf"` -> extracted `chdf_plan_hash`, `"user"` -> `user`) or custom column(s). Default `"hash"`. */
  readonly by?: "hash" | "chdf" | "user" | string | readonly string[];
  /** Ranking metric sorted descending (default `"total_duration_ms"`). */
  readonly sortBy?: QueryLogSortMetric;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  /** Include ClickHouse exception rows (`ExceptionBeforeStart`, `ExceptionWhileProcessing`) alongside `QueryFinish` (default `false`). */
  readonly includeErrors?: boolean;
  /** Filter `is_initial_query = 1` when `is_initial_query` is present on schema (default `true`) so distributed/replicated queries aren't double-counted. */
  readonly initialOnly?: boolean;
  /** Boolean/UInt8 column indicating initial coordinator query (defaults to `"is_initial_query"` when present on schema). */
  readonly initialQuery?: string;
  /** Date column used for primary-key pruning alongside `window` (defaults to `"event_date"` when present on schema). */
  readonly eventDate?: string;
  /** Duration quantiles in `[0, 1]` to compute (default `[0.5, 0.95, 0.99]`). */
  readonly quantiles?: readonly number[];
  /** When `true`, uses ClickHouse approximate quantiles (`quantile(..., { approx: true })`). */
  readonly approx?: boolean;
  /** Query log event type column name (default `"type"`). */
  readonly type?: string;
  /** Query timestamp column name (default `"event_time"`, or annotated `eventTime` role). */
  readonly time?: string;
  /** Normalized query hash column name (default `"normalized_query_hash"`). */
  readonly hash?: string;
  /** Query duration in milliseconds column name (default `"query_duration_ms"`). */
  readonly durationMs?: string;
  /** Rows read column name (default `"read_rows"`). */
  readonly readRows?: string;
  /** Bytes read column name (default `"read_bytes"`). */
  readonly readBytes?: string;
  /** Memory usage bytes column name (default `"memory_usage"`). */
  readonly memoryUsage?: string;
  /** Query user column name (default `"user"`). */
  readonly user?: string;
  /** Query `log_comment` column name (default `"log_comment"`). */
  readonly logComment?: string;
  /** Exception code column name (defaults to `"exception_code"` when present on schema). */
  readonly exceptionCode?: string;
}

export interface SlowQueriesOptions {
  /** Minimum `query_duration_ms` threshold (defaults to `1000` when neither `minReadRows` nor `minMemoryBytes` is set). */
  readonly thresholdMs?: number;
  /** Optional minimum `read_rows` threshold (OR-combined with any other explicit threshold). */
  readonly minReadRows?: number;
  /** Optional minimum `memory_usage` bytes threshold (OR-combined with any other explicit threshold). */
  readonly minMemoryBytes?: number;
  /** Optional relative lookback window (e.g. `"1h"`, `"24h"`). */
  readonly window?: FixedDurationInput;
  /** Restrict to chdf-issued queries (`log_comment` starting with `"chdf:"`, default `false`). */
  readonly chdfOnly?: boolean;
  /** Include exception rows alongside `QueryFinish` (default `false`). */
  readonly includeErrors?: boolean;
  /** Filter `is_initial_query = 1` when `is_initial_query` is present on schema (default `true`). */
  readonly initialOnly?: boolean;
  /** Boolean/UInt8 column indicating initial coordinator query (defaults to `"is_initial_query"` when present). */
  readonly initialQuery?: string;
  /** Date column used for primary-key pruning alongside `window` (defaults to `"event_date"` when present). */
  readonly eventDate?: string;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly type?: string;
  readonly time?: string;
  readonly queryId?: string;
  readonly user?: string;
  readonly durationMs?: string;
  readonly readRows?: string;
  readonly readBytes?: string;
  readonly memoryUsage?: string;
  readonly logComment?: string;
  readonly query?: string;
}

export interface FullScanQueriesOptions {
  /** Minimum `read_rows` to flag as a large scan (default `100000`). */
  readonly minReadRows?: number;
  /** Maximum `result_rows / read_rows` selectivity ratio in `(0, 1]` (default `0.01`). */
  readonly maxSelectivity?: number;
  /** Optional relative lookback window (e.g. `"1h"`, `"24h"`). */
  readonly window?: FixedDurationInput;
  /** Restrict to chdf-issued queries (`log_comment` starting with `"chdf:"`, default `false`). */
  readonly chdfOnly?: boolean;
  /** Include exception rows alongside `QueryFinish` (default `false`). */
  readonly includeErrors?: boolean;
  /** Filter `is_initial_query = 1` when `is_initial_query` is present on schema (default `true`). */
  readonly initialOnly?: boolean;
  /** Boolean/UInt8 column indicating initial coordinator query (defaults to `"is_initial_query"` when present). */
  readonly initialQuery?: string;
  /** Date column used for primary-key pruning alongside `window` (defaults to `"event_date"` when present). */
  readonly eventDate?: string;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly type?: string;
  readonly time?: string;
  readonly queryId?: string;
  readonly user?: string;
  readonly durationMs?: string;
  readonly readRows?: string;
  readonly readBytes?: string;
  readonly resultRows?: string;
  readonly logComment?: string;
  readonly query?: string;
}

export interface PartHealthOptions {
  /** Optional database name filter (e.g. `"default"`). */
  readonly database?: string;
  /** Active-part threshold flagging `part_explosion_warning` (default `300`). */
  readonly warnParts?: number;
  /** Return only tables meeting `active_parts >= warnParts` (default `false`). */
  readonly onlyWarnings?: boolean;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly databaseCol?: string;
  readonly tableCol?: string;
  readonly activeCol?: string;
  readonly rowsCol?: string;
  readonly bytesOnDiskCol?: string;
  readonly uncompressedBytesCol?: string;
  readonly partTypeCol?: string;
}

export interface ColumnCompressionOptions {
  /** Optional database name filter. */
  readonly database?: string;
  /** Optional table name filter. */
  readonly table?: string;
  /** Optional minimum `data_compressed_bytes` filter (default `0`). */
  readonly minBytes?: number;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly databaseCol?: string;
  readonly tableCol?: string;
  readonly nameCol?: string;
  readonly typeCol?: string;
  readonly compressedBytesCol?: string;
  readonly uncompressedBytesCol?: string;
}

export interface StuckMutationsOptions {
  /** Optional database name filter. */
  readonly database?: string;
  /** Return only mutations with a non-empty `latest_fail_reason` (default `false`). */
  readonly onlyFailed?: boolean;
  /** Optional minimum mutation age in seconds (`age_seconds >= minAgeSeconds`). */
  readonly minAgeSeconds?: number;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly databaseCol?: string;
  readonly tableCol?: string;
  readonly mutationIdCol?: string;
  readonly commandCol?: string;
  readonly createTimeCol?: string;
  readonly partsToDoCol?: string;
  readonly isDoneCol?: string;
  readonly latestFailReasonCol?: string;
}

export interface ActiveMergesOptions {
  /** Optional database name filter. */
  readonly database?: string;
  /** Optional table name filter. */
  readonly table?: string;
  /** Return only mutation merges (`is_mutation = 1`, default `false`). */
  readonly onlyMutations?: boolean;
  /** Optional minimum elapsed seconds filter (`elapsed >= minElapsed`). */
  readonly minElapsed?: number;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly databaseCol?: string;
  readonly tableCol?: string;
  readonly elapsedCol?: string;
  readonly progressCol?: string;
  readonly numPartsCol?: string;
  readonly totalSizeBytesCol?: string;
  readonly memoryUsageCol?: string;
  readonly isMutationCol?: string;
}

export interface OpsNamespace {
  readonly queryLogSummary: typeof queryLogSummary;
  readonly slowQueries: typeof slowQueries;
  readonly fullScanQueries: typeof fullScanQueries;
  readonly partHealth: typeof partHealth;
  readonly columnCompression: typeof columnCompression;
  readonly stuckMutations: typeof stuckMutations;
  readonly activeMerges: typeof activeMerges;
}

// ---------------------------------------------------------------------------
// Internal Validation & Pure IR Helpers
// ---------------------------------------------------------------------------

const VALID_SORT_METRICS = /* @__PURE__ */ new Set<QueryLogSortMetric>([
  "total_duration_ms",
  "total_read_bytes",
  "total_read_rows",
  "executions",
  "p95_ms",
  "peak_memory_bytes",
]);

const COMPLETED_QUERY_TYPES = /* @__PURE__ */ Object.freeze(["QueryFinish", "ExceptionBeforeStart", "ExceptionWhileProcessing"]);

function frameColsOf(frame: AnyFrame): readonly Col[] {
  return ((frame as unknown as { readonly cols?: readonly Col[] }).cols ?? []);
}

function optionalCol(
  frame: AnyFrame,
  explicit: string | undefined,
  defaultName: string,
  opts: { readonly numeric?: boolean; readonly caller: string; readonly label: string },
): string | undefined {
  if (explicit !== undefined) {
    const colName = ident(explicit);
    requireCol(frame, colName, opts);
    return colName;
  }
  const cols = frameColsOf(frame);
  if (cols.length === 0) return undefined;
  const found = cols.find((c) => c.name === defaultName);
  if (!found) return undefined;
  requireCol(frame, defaultName, opts);
  return defaultName;
}

function requireBool(val: unknown, fallback: boolean, caller: string, field: string): boolean {
  if (val === undefined) return fallback;
  if (typeof val !== "boolean") {
    fail("E-TYPE", `${caller}({ ${field} }) must be a boolean, got ${val === null ? "null" : typeof val}.`);
  }
  return val;
}

function requireOptionalString(val: unknown, caller: string, field: string): string | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "string" || !val.length) {
    fail("E-TYPE", `${caller}({ ${field} }) must be a non-empty string, got ${String(val)}.`);
  }
  return val;
}

function requirePositiveInt(val: unknown, caller: string, field: string): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 1) {
    fail("E-TYPE", `${caller}({ ${field} }) must be a positive integer, got ${String(val)}.`);
  }
  return val;
}

function requireNonNegNumber(val: unknown, caller: string, field: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    fail("E-TYPE", `${caller}({ ${field} }) must be a non-negative finite number, got ${String(val)}.`);
  }
  return val;
}

function requirePositiveWindow(val: unknown, caller: string): FixedDurationInput | undefined {
  if (val === undefined) return undefined;
  const dur = fixedDuration(val as FixedDurationInput);
  if (BigInt(dur.ns) <= 0n) {
    fail("E-TYPE", `${caller}({ window }) must be a positive duration.`);
  }
  return val as FixedDurationInput;
}

function requireTemporalCol(frame: AnyFrame, colName: string, caller: string, label: string): RType | undefined {
  const col = requireCol(frame, colName, { caller, label });
  if (col && col.rt.kind !== "time" && col.rt.kind !== "date" && col.rt.kind !== "any") {
    fail(
      "E-TYPE",
      `${caller}({ ${label}: ${JSON.stringify(colName)} }) requires a Date, DateTime, or DateTime64 column, got ${col.rt.text || col.rt.kind}.`,
    );
  }
  return col?.rt;
}

function safeRoles(frame: AnyFrame): FrameRoles | undefined {
  const fn = (frame as unknown as { readonly roles?: () => FrameRoles }).roles;
  return typeof fn === "function" ? fn.call(frame) : undefined;
}

function hasColNamed(frame: AnyFrame, name: string): boolean {
  return frameColsOf(frame).some((c) => c.name === name);
}

function resolveTimeCol(frame: AnyFrame, explicit: string | undefined, fallback: string): string {
  if (explicit !== undefined) return ident(explicit);
  const r = safeRoles(frame);
  if (r?.roles.eventTime !== undefined && (!r.inferred.includes("eventTime") || !hasColNamed(frame, fallback))) {
    return r.roles.eventTime;
  }
  return fallback;
}

function resolveUserCol(frame: AnyFrame, explicit: string | undefined, fallback: string): string {
  if (explicit !== undefined) return ident(explicit);
  const r = safeRoles(frame);
  if (
    r?.roles.entityKeys?.length === 1 &&
    (!r.inferred.includes("entityKeys") || !hasColNamed(frame, fallback))
  ) {
    return r.roles.entityKeys[0]!;
  }
  return fallback;
}

function resolveInitialQueryCol(
  frame: AnyFrame,
  initialOnly: boolean,
  explicitCol: string | undefined,
  explicitInitialOnly: unknown,
  caller: string,
): string | undefined {
  if (!initialOnly) return undefined;
  const colName = explicitCol ?? "is_initial_query";
  if (explicitCol !== undefined) {
    requireCol(frame, colName, { caller, label: "initialQuery" });
    return colName;
  }
  const cols = frameColsOf(frame);
  if (cols.some((c) => c.name === colName)) return colName;
  if (cols.length === 0 && explicitInitialOnly === true) return colName;
  return undefined;
}

function resolveEventDateCol(
  frame: AnyFrame,
  windowDur: FixedDurationInput | undefined,
  explicitCol: string | undefined,
  caller: string,
): string | undefined {
  if (windowDur === undefined) return undefined;
  if (explicitCol !== undefined) {
    requireTemporalCol(frame, explicitCol, caller, "eventDate");
    return explicitCol;
  }
  const cols = frameColsOf(frame);
  const found = cols.find((c) => c.name === "event_date");
  if (!found) return undefined;
  requireTemporalCol(frame, "event_date", caller, "eventDate");
  return "event_date";
}

function eventDatePrunePred(
  dateColExpr: Expr<C.ValidType, boolean>,
  windowDur: FixedDurationInput,
  timeRt: RType | undefined,
): Expr<TBool, boolean> {
  const windowNs = BigInt(fixedDuration(windowDur).ns);
  const zone = timeRt ? zoneOf(timeRt) : undefined;
  const backNs = zone ? windowNs + 25n * HOUR_NS : windowNs + 2n * DAY_NS;
  const refDate = relativeDate({ kind: "fixed", ns: backNs.toString() }, zone ?? "UTC");
  return (dateColExpr as unknown as { ge(v: unknown): Expr<TBool, boolean> }).ge(refDate);
}

interface QuantileCol {
  readonly q: number;
  readonly name: string;
}

function formatQuantileName(q: number): string {
  const pct = Math.round(q * 1e6) / 1e4;
  return `p${String(pct).replace(".", "_")}_ms`;
}

function resolveQuantiles(
  rawQuantiles: unknown,
  rawApprox: unknown,
  defaultQs: readonly number[],
  caller: string,
): { readonly quantiles: readonly QuantileCol[]; readonly approx: boolean } {
  const approx = requireBool(rawApprox, false, caller, "approx");
  const qs = rawQuantiles === undefined ? defaultQs : rawQuantiles;
  if (!Array.isArray(qs) || qs.length === 0) {
    fail("E-TYPE", `${caller}({ quantiles }) must be a non-empty array of numbers in [0, 1].`);
  }
  const seen = new Set<string>();
  const out: QuantileCol[] = [];
  for (const q of qs) {
    if (typeof q !== "number" || !Number.isFinite(q) || q < 0 || q > 1) {
      fail("E-TYPE", `${caller}({ quantiles }) entries must be finite numbers in [0, 1], got ${String(q)}.`);
    }
    const name = formatQuantileName(q);
    if (seen.has(name)) {
      fail("E-TYPE", `${caller}({ quantiles }) produced duplicate output column ${JSON.stringify(name)}.`);
    }
    seen.add(name);
    out.push({ q, name });
  }
  return { quantiles: out, approx };
}

function dedupe(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of items) {
    if (!seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}

function sortBySpecs(frame: Frame<DynamicSchema>, specs: readonly unknown[]): Frame<DynamicSchema> {
  if (specs.length === 0) return frame;
  return (frame as unknown as { sortBy(...s: unknown[]): Frame<DynamicSchema> }).sortBy(...specs).untyped();
}

function additiveRole(): Measure {
  return Object.freeze({ kind: "additive" as const });
}

function nonAdditiveRole(reason: string): Measure {
  return Object.freeze({ kind: "nonAdditive" as const, reason });
}

function ratioRole(numerator: string, denominator: string): Measure {
  return Object.freeze({ kind: "ratio" as const, numerator, denominator });
}

function queryTypePred(col: { cast(ty: unknown): Expr<C.TStr, boolean> }, includeErrors: boolean): Expr<TBool, boolean> {
  const s = col.cast(t.String);
  return includeErrors ? s.isIn(COMPLETED_QUERY_TYPES) : s.eq("QueryFinish");
}

function chdfCommentPred(col: { cast(ty: unknown): Expr<C.TStr, boolean> }): Expr<TBool, boolean> {
  return col.cast(t.String).str.startsWith("chdf:");
}

// ---------------------------------------------------------------------------
// 1. Query Log Hotspot Summary (`queryLogSummary`)
// ---------------------------------------------------------------------------

/**
 * Group `system.query_log` (filtering `type = 'QueryFinish'` and `is_initial_query = 1` when present, with optional
 * `window` lookback + `event_date` PK pruning and `chdfOnly: true`) by `normalized_query_hash` (preset `"hash"`),
 * extracted `chdf_plan_hash` (preset `"chdf"`), `user` (preset `"user"`), or custom `by` column(s).
 *
 * For clusters / ClickHouse Cloud replicas, query `clusterAllReplicas('default', system.query_log)`:
 * `conn.query(sql\`SELECT * FROM clusterAllReplicas('default', system.query_log)\`).pipe(ops.queryLogSummary({ window: "1h", initialOnly: true }))`
 *
 * Computes `executions`, `total_duration_ms`, latency quantiles (`p50_ms`, `p95_ms`, `p99_ms` by default),
 * `total_read_rows`, `total_read_bytes`, `peak_memory_bytes`, `avg_read_rows`, `error_count`, and `error_rate`,
 * sorted descending by `sortBy`.
 */
export const queryLogSummary: <S extends Schema = DynamicSchema>(opts?: QueryLogSummaryOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "ops.queryLogSummary",
  "1 window chdfOnly by sortBy limit includeErrors initialOnly initialQuery eventDate quantiles approx type time hash durationMs readRows readBytes memoryUsage user logComment exceptionCode",
  <S extends Schema = DynamicSchema>(opts: QueryLogSummaryOptions = {}): FrameFn<S, DynamicSchema> => {
    const windowDur = requirePositiveWindow(opts.window, "ops.queryLogSummary");
    const chdfOnly = requireBool(opts.chdfOnly, false, "ops.queryLogSummary", "chdfOnly");
    const includeErrors = requireBool(opts.includeErrors, false, "ops.queryLogSummary", "includeErrors");
    const initialOnly = requireBool(opts.initialOnly, true, "ops.queryLogSummary", "initialOnly");
    const sortMetric = opts.sortBy ?? "total_duration_ms";
    if (!VALID_SORT_METRICS.has(sortMetric)) {
      fail(
        "E-TYPE",
        `ops.queryLogSummary({ sortBy }) must be one of ${[...VALID_SORT_METRICS].join(", ")}, got ${JSON.stringify(sortMetric)}.`,
      );
    }
    const { quantiles, approx } = resolveQuantiles(opts.quantiles, opts.approx, [0.5, 0.95, 0.99], "ops.queryLogSummary");
    if (sortMetric === "p95_ms" && !quantiles.some((qc) => qc.name === "p95_ms")) {
      fail("E-TYPE", 'ops.queryLogSummary({ sortBy: "p95_ms" }) requires 0.95 in quantiles.');
    }
    const limit = requirePositiveInt(opts.limit, "ops.queryLogSummary", "limit");

    const typeCol = ident(opts.type ?? "type");
    const hashCol = ident(opts.hash ?? "normalized_query_hash");
    const durCol = ident(opts.durationMs ?? "query_duration_ms");
    const readRowsCol = ident(opts.readRows ?? "read_rows");
    const readBytesCol = ident(opts.readBytes ?? "read_bytes");
    const memCol = ident(opts.memoryUsage ?? "memory_usage");
    const logCommentCol = ident(opts.logComment ?? "log_comment");
    const explicitExcCol = opts.exceptionCode !== undefined ? ident(opts.exceptionCode) : undefined;
    const explicitInitialCol = opts.initialQuery !== undefined ? ident(opts.initialQuery) : undefined;
    const explicitDateCol = opts.eventDate !== undefined ? ident(opts.eventDate) : undefined;

    let extractChdfHash = false;
    let groupColsKind: "hash" | "chdf" | "user" | "custom" = "hash";
    let customGroupCols: readonly string[] = [];
    const rawBy = opts.by;
    if (rawBy === undefined || rawBy === "hash") {
      groupColsKind = "hash";
      customGroupCols = [hashCol];
    } else if (rawBy === "chdf") {
      groupColsKind = "chdf";
      extractChdfHash = true;
      customGroupCols = ["chdf_plan_hash"];
    } else if (rawBy === "user") {
      groupColsKind = "user";
    } else if (typeof rawBy === "string") {
      groupColsKind = "custom";
      customGroupCols = [ident(rawBy)];
    } else if (Array.isArray(rawBy)) {
      if (rawBy.length === 0) fail("E-TYPE", "ops.queryLogSummary({ by }) must contain at least one column.");
      const list: string[] = [];
      for (const item of rawBy) {
        if (typeof item !== "string") {
          fail("E-TYPE", `ops.queryLogSummary({ by }) entries must be column name strings, got ${item === null ? "null" : typeof item}.`);
        }
        if (item === "chdf_plan_hash") extractChdfHash = true;
        list.push(ident(item));
      }
      groupColsKind = "custom";
      customGroupCols = dedupe(list);
    } else {
      fail("E-TYPE", `ops.queryLogSummary({ by }) must be "hash", "chdf", "user", a column name, or array of column names.`);
    }

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.queryLogSummary", undefined, { serverOnly: true });
      const timeCol = resolveTimeCol(frame, opts.time, "event_time");
      const userCol = resolveUserCol(frame, opts.user, "user");
      const groupCols = groupColsKind === "user" ? [userCol] : customGroupCols;

      requireCol(frame, typeCol, { caller: "ops.queryLogSummary", label: "type" });
      const timeRt = windowDur !== undefined ? requireTemporalCol(frame, timeCol, "ops.queryLogSummary", "time") : undefined;
      requireCol(frame, durCol, { numeric: true, caller: "ops.queryLogSummary", label: "durationMs" });
      requireCol(frame, readRowsCol, { numeric: true, caller: "ops.queryLogSummary", label: "readRows" });
      requireCol(frame, readBytesCol, { numeric: true, caller: "ops.queryLogSummary", label: "readBytes" });
      requireCol(frame, memCol, { numeric: true, caller: "ops.queryLogSummary", label: "memoryUsage" });
      if (chdfOnly || extractChdfHash) {
        requireCol(frame, logCommentCol, { caller: "ops.queryLogSummary", label: "logComment" });
      }
      for (const c of groupCols) {
        if (c === "chdf_plan_hash" && extractChdfHash) continue;
        requireCol(frame, c, { caller: "ops.queryLogSummary", label: "by" });
      }
      const excCol = optionalCol(frame, explicitExcCol, "exception_code", {
        numeric: true,
        caller: "ops.queryLogSummary",
        label: "exceptionCode",
      });
      const initialCol = resolveInitialQueryCol(frame, initialOnly, explicitInitialCol, opts.initialOnly, "ops.queryLogSummary");
      const dateCol = resolveEventDateCol(frame, windowDur, explicitDateCol, "ops.queryLogSummary");

      let cur = (frame as Frame<S>)
        .untyped()
        .filter((r) => {
          const preds: Expr<TBool, boolean>[] = [queryTypePred(r[typeCol]!, includeErrors)];
          if (initialCol !== undefined) preds.push(r[initialCol]!.cast(t.Int64).eq(1));
          if (windowDur !== undefined) {
            if (dateCol !== undefined) preds.push(eventDatePrunePred(r[dateCol]!, windowDur, timeRt));
            preds.push(r[timeCol]!.ge(ago(windowDur) as never));
          }
          if (chdfOnly) preds.push(chdfCommentPred(r[logCommentCol]!));
          return preds.reduce((acc, p) => acc.and(p));
        })
        .untyped();

      if (extractChdfHash) {
        const WS = [" ", "\t", "\n", "\r"];
        cur = cur
          .assign((r) => {
            const cmt = r[logCommentCol]!.cast(t.String);
            const firstChar = cmt.str.slice(6, 1);
            const branches: [Expr<TBool, boolean>, Expr<C.TStr, boolean>][] = [
              [cmt.isNull().or(cmt.str.startsWith("chdf:").not()), lit(null, t.String)],
              [firstChar.eq("").or(firstChar.isIn(WS)), lit(null, t.String)],
            ];
            for (let k = 1; k <= 64; k++) {
              branches.push([cmt.str.slice(6 + k, 1).isIn(WS), cmt.str.slice(6, k)]);
            }
            return {
              chdf_plan_hash: when(branches as never, cmt.str.slice(6)),
            };
          })
          .untyped();
      }

      const grouped = cur
        .groupBy(groupCols as never)
        .agg((r) => {
          const d = r[durCol]!.cast(t.Float64);
          const rr = r[readRowsCol]!.cast(t.Float64);
          const rb = r[readBytesCol]!.cast(t.Float64);
          const mem = r[memCol]!.cast(t.Float64);
          const typeNotFinish = r[typeCol]!.cast(t.String).ne("QueryFinish");
          const isErr = excCol ? typeNotFinish.or(r[excCol]!.cast(t.Int64).ne(0)) : typeNotFinish;
          const qObj: Record<string, unknown> = {};
          for (const qc of quantiles) {
            qObj[qc.name] = approx ? d.quantile(qc.q, { approx: true }) : d.quantile(qc.q);
          }
          return {
            executions: count(),
            total_duration_ms: d.sum(),
            ...qObj,
            total_read_rows: rr.sum(),
            total_read_bytes: rb.sum(),
            peak_memory_bytes: mem.max(),
            error_count: count().where(isErr),
          };
        })
        .untyped();

      let out = grouped
        .assign((r) => {
          const execs = r["executions"]!.cast(t.Float64);
          const totRows = r["total_read_rows"]!.cast(t.Float64);
          const errs = r["error_count"]!.cast(t.Float64);
          return {
            avg_read_rows: when([[execs.gt(0), totRows.div(execs)]], lit(0, t.Float64)),
            error_rate: when([[execs.gt(0), errs.div(execs)]], lit(0, t.Float64)),
          };
        })
        .untyped()
        .withRoles({
          measures: Object.freeze([
            Object.freeze(["executions", additiveRole()] as const),
            Object.freeze(["total_duration_ms", additiveRole()] as const),
            ...quantiles.map((qc) =>
              Object.freeze([qc.name, nonAdditiveRole("Duration quantile cannot be summed or averaged.")] as const),
            ),
            Object.freeze(["total_read_rows", additiveRole()] as const),
            Object.freeze(["total_read_bytes", additiveRole()] as const),
            Object.freeze(["peak_memory_bytes", nonAdditiveRole("Peak memory is a maximum and cannot be summed.")] as const),
            Object.freeze(["avg_read_rows", ratioRole("total_read_rows", "executions")] as const),
            Object.freeze(["error_count", additiveRole()] as const),
            Object.freeze(["error_rate", ratioRole("error_count", "executions")] as const),
          ]),
        })
        .untyped();

      out = sortBySpecs(out, [desc(sortMetric), ...groupCols.map((c) => asc(c))]);
      if (limit !== undefined) out = out.limit(limit).untyped();
      return out;
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 2. Slow & Heavy Query Diagnostics (`slowQueries`)
// ---------------------------------------------------------------------------

/**
 * Filter `system.query_log` for queries exceeding `thresholdMs` (default `1000`), `minReadRows`, or
 * `minMemoryBytes`, returning a clean diagnostic projection sorted slowest-first.
 */
export const slowQueries: <S extends Schema = DynamicSchema>(opts?: SlowQueriesOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "ops.slowQueries",
  "1 thresholdMs minReadRows minMemoryBytes window chdfOnly includeErrors initialOnly initialQuery eventDate limit type time queryId user durationMs readRows readBytes memoryUsage logComment query",
  <S extends Schema = DynamicSchema>(opts: SlowQueriesOptions = {}): FrameFn<S, DynamicSchema> => {
    const hasExplicitThreshold = opts.thresholdMs !== undefined;
    const hasMinRows = opts.minReadRows !== undefined;
    const hasMinMem = opts.minMemoryBytes !== undefined;
    const thresholdMs = hasExplicitThreshold
      ? requireNonNegNumber(opts.thresholdMs, "ops.slowQueries", "thresholdMs")
      : !hasMinRows && !hasMinMem
        ? 1000
        : undefined;
    const minReadRows = hasMinRows ? requireNonNegNumber(opts.minReadRows, "ops.slowQueries", "minReadRows") : undefined;
    const minMemoryBytes = hasMinMem ? requireNonNegNumber(opts.minMemoryBytes, "ops.slowQueries", "minMemoryBytes") : undefined;
    const windowDur = requirePositiveWindow(opts.window, "ops.slowQueries");
    const chdfOnly = requireBool(opts.chdfOnly, false, "ops.slowQueries", "chdfOnly");
    const includeErrors = requireBool(opts.includeErrors, false, "ops.slowQueries", "includeErrors");
    const initialOnly = requireBool(opts.initialOnly, true, "ops.slowQueries", "initialOnly");
    const limit = requirePositiveInt(opts.limit, "ops.slowQueries", "limit");

    const typeCol = ident(opts.type ?? "type");
    const queryIdCol = ident(opts.queryId ?? "query_id");
    const durCol = ident(opts.durationMs ?? "query_duration_ms");
    const readRowsCol = ident(opts.readRows ?? "read_rows");
    const readBytesCol = ident(opts.readBytes ?? "read_bytes");
    const memCol = ident(opts.memoryUsage ?? "memory_usage");
    const logCommentCol = ident(opts.logComment ?? "log_comment");
    const queryCol = ident(opts.query ?? "query");
    const explicitInitialCol = opts.initialQuery !== undefined ? ident(opts.initialQuery) : undefined;
    const explicitDateCol = opts.eventDate !== undefined ? ident(opts.eventDate) : undefined;

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.slowQueries", undefined, { serverOnly: true });
      const timeCol = resolveTimeCol(frame, opts.time, "event_time");
      const userCol = resolveUserCol(frame, opts.user, "user");

      requireCol(frame, typeCol, { caller: "ops.slowQueries", label: "type" });
      const timeRt = requireTemporalCol(frame, timeCol, "ops.slowQueries", "time");
      requireCol(frame, queryIdCol, { caller: "ops.slowQueries", label: "queryId" });
      requireCol(frame, userCol, { caller: "ops.slowQueries", label: "user" });
      requireCol(frame, durCol, { numeric: true, caller: "ops.slowQueries", label: "durationMs" });
      requireCol(frame, readRowsCol, { numeric: true, caller: "ops.slowQueries", label: "readRows" });
      requireCol(frame, readBytesCol, { numeric: true, caller: "ops.slowQueries", label: "readBytes" });
      requireCol(frame, memCol, { numeric: true, caller: "ops.slowQueries", label: "memoryUsage" });
      requireCol(frame, logCommentCol, { caller: "ops.slowQueries", label: "logComment" });
      requireCol(frame, queryCol, { caller: "ops.slowQueries", label: "query" });

      const initialCol = resolveInitialQueryCol(frame, initialOnly, explicitInitialCol, opts.initialOnly, "ops.slowQueries");
      const dateCol = resolveEventDateCol(frame, windowDur, explicitDateCol, "ops.slowQueries");

      let out = (frame as Frame<S>)
        .untyped()
        .filter((r) => {
          const preds: Expr<TBool, boolean>[] = [queryTypePred(r[typeCol]!, includeErrors)];
          if (initialCol !== undefined) preds.push(r[initialCol]!.cast(t.Int64).eq(1));
          if (windowDur !== undefined) {
            if (dateCol !== undefined) preds.push(eventDatePrunePred(r[dateCol]!, windowDur, timeRt));
            preds.push(r[timeCol]!.ge(ago(windowDur) as never));
          }
          if (chdfOnly) preds.push(chdfCommentPred(r[logCommentCol]!));
          const triggers: Expr<TBool, boolean>[] = [];
          if (thresholdMs !== undefined) triggers.push(r[durCol]!.cast(t.Float64).ge(thresholdMs));
          if (minReadRows !== undefined) triggers.push(r[readRowsCol]!.cast(t.Float64).ge(minReadRows));
          if (minMemoryBytes !== undefined) triggers.push(r[memCol]!.cast(t.Float64).ge(minMemoryBytes));
          if (triggers.length > 0) preds.push(triggers.reduce((acc, p) => acc.or(p)));
          return preds.reduce((acc, p) => acc.and(p));
        })
        .untyped()
        .select((r) => ({
          event_time: r[timeCol]!,
          query_id: r[queryIdCol]!,
          user: r[userCol]!,
          query_duration_ms: r[durCol]!,
          read_rows: r[readRowsCol]!,
          read_bytes: r[readBytesCol]!,
          memory_usage: r[memCol]!,
          log_comment: r[logCommentCol]!,
          query: r[queryCol]!,
        }))
        .untyped();

      out = sortBySpecs(out, [desc("query_duration_ms"), desc("event_time"), asc("query_id")]);
      if (limit !== undefined) out = out.limit(limit).untyped();
      return out;
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 3. Full-Scan / Poor-Selectivity Query Detection (`fullScanQueries`)
// ---------------------------------------------------------------------------

/**
 * Detect queries in `system.query_log` reading at least `minReadRows` (default `100000`) with low
 * read-to-result efficiency (`result_rows / read_rows <= maxSelectivity`, default `0.01`).
 * Emits zero-guarded `selectivity` and `scan_ratio` tagged `nonAdditive`, sorted by `read_rows` descending.
 */
export const fullScanQueries: <S extends Schema = DynamicSchema>(opts?: FullScanQueriesOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "ops.fullScanQueries",
  "1 minReadRows maxSelectivity window chdfOnly includeErrors initialOnly initialQuery eventDate limit type time queryId user durationMs readRows readBytes resultRows logComment query",
  <S extends Schema = DynamicSchema>(opts: FullScanQueriesOptions = {}): FrameFn<S, DynamicSchema> => {
    const minReadRows = opts.minReadRows ?? 100_000;
    if (typeof minReadRows !== "number" || !Number.isFinite(minReadRows) || minReadRows <= 0) {
      fail("E-TYPE", `ops.fullScanQueries({ minReadRows }) must be a positive finite number, got ${String(minReadRows)}.`);
    }
    const maxSelectivity = opts.maxSelectivity ?? 0.01;
    if (typeof maxSelectivity !== "number" || !Number.isFinite(maxSelectivity) || maxSelectivity <= 0 || maxSelectivity > 1) {
      fail("E-TYPE", `ops.fullScanQueries({ maxSelectivity }) must be in (0, 1], got ${String(maxSelectivity)}.`);
    }
    const windowDur = requirePositiveWindow(opts.window, "ops.fullScanQueries");
    const chdfOnly = requireBool(opts.chdfOnly, false, "ops.fullScanQueries", "chdfOnly");
    const includeErrors = requireBool(opts.includeErrors, false, "ops.fullScanQueries", "includeErrors");
    const initialOnly = requireBool(opts.initialOnly, true, "ops.fullScanQueries", "initialOnly");
    const limit = requirePositiveInt(opts.limit, "ops.fullScanQueries", "limit");

    const typeCol = ident(opts.type ?? "type");
    const queryIdCol = ident(opts.queryId ?? "query_id");
    const durCol = ident(opts.durationMs ?? "query_duration_ms");
    const readRowsCol = ident(opts.readRows ?? "read_rows");
    const readBytesCol = ident(opts.readBytes ?? "read_bytes");
    const resultRowsCol = ident(opts.resultRows ?? "result_rows");
    const logCommentCol = ident(opts.logComment ?? "log_comment");
    const queryCol = ident(opts.query ?? "query");
    const explicitInitialCol = opts.initialQuery !== undefined ? ident(opts.initialQuery) : undefined;
    const explicitDateCol = opts.eventDate !== undefined ? ident(opts.eventDate) : undefined;

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.fullScanQueries", undefined, { serverOnly: true });
      const timeCol = resolveTimeCol(frame, opts.time, "event_time");
      const userCol = resolveUserCol(frame, opts.user, "user");

      requireCol(frame, typeCol, { caller: "ops.fullScanQueries", label: "type" });
      const timeRt = requireTemporalCol(frame, timeCol, "ops.fullScanQueries", "time");
      requireCol(frame, queryIdCol, { caller: "ops.fullScanQueries", label: "queryId" });
      requireCol(frame, userCol, { caller: "ops.fullScanQueries", label: "user" });
      requireCol(frame, durCol, { numeric: true, caller: "ops.fullScanQueries", label: "durationMs" });
      requireCol(frame, readRowsCol, { numeric: true, caller: "ops.fullScanQueries", label: "readRows" });
      requireCol(frame, readBytesCol, { numeric: true, caller: "ops.fullScanQueries", label: "readBytes" });
      requireCol(frame, resultRowsCol, { numeric: true, caller: "ops.fullScanQueries", label: "resultRows" });
      requireCol(frame, logCommentCol, { caller: "ops.fullScanQueries", label: "logComment" });
      requireCol(frame, queryCol, { caller: "ops.fullScanQueries", label: "query" });

      const initialCol = resolveInitialQueryCol(frame, initialOnly, explicitInitialCol, opts.initialOnly, "ops.fullScanQueries");
      const dateCol = resolveEventDateCol(frame, windowDur, explicitDateCol, "ops.fullScanQueries");

      let out = (frame as Frame<S>)
        .untyped()
        .filter((r) => {
          const preds: Expr<TBool, boolean>[] = [
            queryTypePred(r[typeCol]!, includeErrors),
            r[readRowsCol]!.cast(t.Float64).ge(minReadRows),
          ];
          if (initialCol !== undefined) preds.push(r[initialCol]!.cast(t.Int64).eq(1));
          if (windowDur !== undefined) {
            if (dateCol !== undefined) preds.push(eventDatePrunePred(r[dateCol]!, windowDur, timeRt));
            preds.push(r[timeCol]!.ge(ago(windowDur) as never));
          }
          if (chdfOnly) preds.push(chdfCommentPred(r[logCommentCol]!));
          return preds.reduce((acc, p) => acc.and(p));
        })
        .untyped()
        .select((r) => {
          const readRows = r[readRowsCol]!.cast(t.Float64);
          const resRows = r[resultRowsCol]!.cast(t.Float64);
          return {
            event_time: r[timeCol]!,
            query_id: r[queryIdCol]!,
            user: r[userCol]!,
            query_duration_ms: r[durCol]!,
            read_rows: r[readRowsCol]!,
            result_rows: r[resultRowsCol]!,
            read_bytes: r[readBytesCol]!,
            selectivity: when([[readRows.gt(0), resRows.div(readRows)]], lit(0, t.Float64)),
            scan_ratio: when([[resRows.gt(0), readRows.div(resRows)]], readRows),
            log_comment: r[logCommentCol]!,
            query: r[queryCol]!,
          };
        })
        .untyped()
        .filter((r) => r["selectivity"]!.cast(t.Float64).le(maxSelectivity))
        .untyped()
        .withRoles({
          measures: Object.freeze([
            Object.freeze(["selectivity", nonAdditiveRole("Query selectivity ratio cannot be summed or averaged.")] as const),
            Object.freeze(["scan_ratio", nonAdditiveRole("Query scan amplification ratio cannot be summed or averaged.")] as const),
          ]),
        })
        .untyped();

      out = sortBySpecs(out, [desc("read_rows"), desc("query_duration_ms"), asc("query_id")]);
      if (limit !== undefined) out = out.limit(limit).untyped();
      return out;
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 4. MergeTree Part Health (`partHealth`)
// ---------------------------------------------------------------------------

/**
 * Analyze `system.parts` (`active = 1`) grouped by `(database, table)`: `active_parts`, `total_rows`,
 * `bytes_on_disk`, `uncompressed_bytes`, zero-guarded `compression_ratio` (`nonAdditive`), `compact_parts`,
 * `wide_parts`, `avg_rows_per_part`, and `part_explosion_warning` (`active_parts >= warnParts`, default `300`),
 * sorted by `active_parts` descending.
 */
export const partHealth: <S extends Schema = DynamicSchema>(opts?: PartHealthOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "ops.partHealth",
  "1 database warnParts onlyWarnings limit databaseCol tableCol activeCol rowsCol bytesOnDiskCol uncompressedBytesCol partTypeCol",
  <S extends Schema = DynamicSchema>(opts: PartHealthOptions = {}): FrameFn<S, DynamicSchema> => {
    const database = requireOptionalString(opts.database, "ops.partHealth", "database");
    const warnParts = opts.warnParts ?? 300;
    if (typeof warnParts !== "number" || !Number.isSafeInteger(warnParts) || warnParts < 1) {
      fail("E-TYPE", `ops.partHealth({ warnParts }) must be a positive integer, got ${String(warnParts)}.`);
    }
    const onlyWarnings = requireBool(opts.onlyWarnings, false, "ops.partHealth", "onlyWarnings");
    const limit = requirePositiveInt(opts.limit, "ops.partHealth", "limit");

    const dbCol = ident(opts.databaseCol ?? "database");
    const tblCol = ident(opts.tableCol ?? "table");
    const activeCol = ident(opts.activeCol ?? "active");
    const rowsCol = ident(opts.rowsCol ?? "rows");
    const diskCol = ident(opts.bytesOnDiskCol ?? "bytes_on_disk");
    const uncompCol = ident(opts.uncompressedBytesCol ?? "data_uncompressed_bytes");
    const partTypeCol = ident(opts.partTypeCol ?? "part_type");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.partHealth", undefined, { serverOnly: true });
      requireCol(frame, dbCol, { caller: "ops.partHealth", label: "databaseCol" });
      requireCol(frame, tblCol, { caller: "ops.partHealth", label: "tableCol" });
      requireCol(frame, activeCol, { caller: "ops.partHealth", label: "activeCol" });
      requireCol(frame, rowsCol, { numeric: true, caller: "ops.partHealth", label: "rowsCol" });
      requireCol(frame, diskCol, { numeric: true, caller: "ops.partHealth", label: "bytesOnDiskCol" });
      requireCol(frame, uncompCol, { numeric: true, caller: "ops.partHealth", label: "uncompressedBytesCol" });
      requireCol(frame, partTypeCol, { caller: "ops.partHealth", label: "partTypeCol" });

      let cur = (frame as Frame<S>)
        .untyped()
        .filter((r) => {
          const activePred = r[activeCol]!.cast(t.Int64).eq(1);
          return database !== undefined ? activePred.and(r[dbCol]!.cast(t.String).eq(database)) : activePred;
        })
        .untyped()
        .groupBy([dbCol, tblCol] as never)
        .agg((r) => {
          const pType = r[partTypeCol]!.cast(t.String);
          return {
            active_parts: count(),
            total_rows: r[rowsCol]!.sum(),
            bytes_on_disk: r[diskCol]!.sum(),
            uncompressed_bytes: r[uncompCol]!.sum(),
            compact_parts: count().where(pType.eq("Compact")),
            wide_parts: count().where(pType.eq("Wide")),
          };
        })
        .untyped()
        .assign((r) => {
          const parts = r["active_parts"]!.cast(t.Float64);
          const totalRows = r["total_rows"]!.cast(t.Float64);
          const disk = r["bytes_on_disk"]!.cast(t.Float64);
          const uncomp = r["uncompressed_bytes"]!.cast(t.Float64);
          return {
            compression_ratio: when([[disk.gt(0), uncomp.div(disk)]], lit(0, t.Float64)),
            avg_rows_per_part: when([[parts.gt(0), totalRows.div(parts)]], lit(0, t.Float64)),
            part_explosion_warning: r["active_parts"]!.cast(t.Int64).ge(warnParts),
          };
        })
        .untyped();

      if (onlyWarnings) {
        cur = cur.filter((r) => r["part_explosion_warning"]!).untyped();
      }

      let out = cur
        .withRoles({
          measures: Object.freeze([
            Object.freeze(["active_parts", additiveRole()] as const),
            Object.freeze(["total_rows", additiveRole()] as const),
            Object.freeze(["bytes_on_disk", additiveRole()] as const),
            Object.freeze(["uncompressed_bytes", additiveRole()] as const),
            Object.freeze(["compact_parts", additiveRole()] as const),
            Object.freeze(["wide_parts", additiveRole()] as const),
            Object.freeze(["compression_ratio", nonAdditiveRole("Compression ratio cannot be summed or averaged across tables.")] as const),
            Object.freeze(["avg_rows_per_part", ratioRole("total_rows", "active_parts")] as const),
          ]),
        })
        .untyped();

      out = sortBySpecs(out, [desc("active_parts"), desc("bytes_on_disk"), asc(dbCol), asc(tblCol)]);
      if (limit !== undefined) out = out.limit(limit).untyped();
      return out;
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 5. Column Compression & Storage Share (`columnCompression`)
// ---------------------------------------------------------------------------

/**
 * Analyze `system.columns` or `system.parts_columns` grouped by `(database, table, name, type)`:
 * `data_compressed_bytes`, `data_uncompressed_bytes`, zero-guarded `compression_ratio` (`nonAdditive`),
 * and `pct_of_table_bytes` via `.over({ by: ["database", "table"] })` (`nonAdditive`), sorted by
 * `data_compressed_bytes` descending.
 */
export const columnCompression: <S extends Schema = DynamicSchema>(opts?: ColumnCompressionOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "ops.columnCompression",
  "1 database table minBytes limit databaseCol tableCol nameCol typeCol compressedBytesCol uncompressedBytesCol",
  <S extends Schema = DynamicSchema>(opts: ColumnCompressionOptions = {}): FrameFn<S, DynamicSchema> => {
    const database = requireOptionalString(opts.database, "ops.columnCompression", "database");
    const table = requireOptionalString(opts.table, "ops.columnCompression", "table");
    const minBytes = opts.minBytes !== undefined ? requireNonNegNumber(opts.minBytes, "ops.columnCompression", "minBytes") : 0;
    const limit = requirePositiveInt(opts.limit, "ops.columnCompression", "limit");

    const dbCol = ident(opts.databaseCol ?? "database");
    const tblCol = ident(opts.tableCol ?? "table");
    const explicitNameCol = opts.nameCol !== undefined ? ident(opts.nameCol) : undefined;
    const typeCol = ident(opts.typeCol ?? "type");
    const explicitCompCol = opts.compressedBytesCol !== undefined ? ident(opts.compressedBytesCol) : undefined;
    const explicitUncompCol = opts.uncompressedBytesCol !== undefined ? ident(opts.uncompressedBytesCol) : undefined;

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.columnCompression", undefined, { serverOnly: true });
      const colNames = new Set(frameColsOf(frame).map((c) => c.name));
      const isPartsColumns =
        colNames.has("column_data_compressed_bytes") &&
        colNames.has("column") &&
        colNames.has("active");

      const nameCol = explicitNameCol ?? (isPartsColumns ? "column" : "name");
      const compCol = explicitCompCol ?? (isPartsColumns ? "column_data_compressed_bytes" : "data_compressed_bytes");
      const uncompCol = explicitUncompCol ?? (isPartsColumns ? "column_data_uncompressed_bytes" : "data_uncompressed_bytes");

      requireCol(frame, dbCol, { caller: "ops.columnCompression", label: "databaseCol" });
      requireCol(frame, tblCol, { caller: "ops.columnCompression", label: "tableCol" });
      requireCol(frame, nameCol, { caller: "ops.columnCompression", label: "nameCol" });
      requireCol(frame, typeCol, { caller: "ops.columnCompression", label: "typeCol" });
      requireCol(frame, compCol, { numeric: true, caller: "ops.columnCompression", label: "compressedBytesCol" });
      requireCol(frame, uncompCol, { numeric: true, caller: "ops.columnCompression", label: "uncompressedBytesCol" });
      if (isPartsColumns) {
        requireCol(frame, "active", { caller: "ops.columnCompression", label: "active" });
      }

      let cur = (frame as Frame<S>).untyped();
      if (isPartsColumns || database !== undefined || table !== undefined) {
        cur = cur
          .filter((r) => {
            const preds: Expr<TBool, boolean>[] = [];
            if (isPartsColumns) preds.push(r["active"]!.cast(t.Int64).eq(1));
            if (database !== undefined) preds.push(r[dbCol]!.cast(t.String).eq(database));
            if (table !== undefined) preds.push(r[tblCol]!.cast(t.String).eq(table));
            return preds.reduce((acc, p) => acc.and(p));
          })
          .untyped();
      }

      const tableBytesTmp = "__ops_table_bytes";
      let out = cur
        .groupBy([dbCol, tblCol, nameCol, typeCol] as never)
        .agg((r) => ({
          data_compressed_bytes: r[compCol]!.sum(),
          data_uncompressed_bytes: r[uncompCol]!.sum(),
        }))
        .untyped()
        .assign((r) => ({
          [tableBytesTmp]: r["data_compressed_bytes"]!.cast(t.Float64).sum().over({ by: [dbCol, tblCol] as never }),
        }))
        .untyped()
        .assign((r) => {
          const comp = r["data_compressed_bytes"]!.cast(t.Float64);
          const uncomp = r["data_uncompressed_bytes"]!.cast(t.Float64);
          const tblBytes = r[tableBytesTmp]!.cast(t.Float64);
          return {
            compression_ratio: when([[comp.gt(0), uncomp.div(comp)]], lit(0, t.Float64)),
            pct_of_table_bytes: when([[tblBytes.gt(0), comp.div(tblBytes)]], lit(0, t.Float64)),
          };
        })
        .untyped()
        .drop(tableBytesTmp as never)
        .untyped();

      if (minBytes > 0) {
        out = out.filter((r) => r["data_compressed_bytes"]!.cast(t.Float64).ge(minBytes)).untyped();
      }

      out = out
        .withRoles({
          measures: Object.freeze([
            Object.freeze(["data_compressed_bytes", additiveRole()] as const),
            Object.freeze(["data_uncompressed_bytes", additiveRole()] as const),
            Object.freeze(["compression_ratio", nonAdditiveRole("Column compression ratio cannot be summed or averaged.")] as const),
            Object.freeze(["pct_of_table_bytes", nonAdditiveRole("Table storage share cannot be summed across tables.")] as const),
          ]),
        })
        .untyped();

      out = sortBySpecs(out, [desc("data_compressed_bytes"), asc(dbCol), asc(tblCol), asc(nameCol)]);
      if (limit !== undefined) out = out.limit(limit).untyped();
      return out;
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 6. Stuck / Active Mutations (`stuckMutations`)
// ---------------------------------------------------------------------------

/**
 * Filter `system.mutations` (`is_done = 0`) for active, failing, or long-running mutations, computing
 * `age_seconds` via `now().dt.diff(create_time, "s")`, sorted by `parts_to_do` descending.
 */
export const stuckMutations: <S extends Schema = DynamicSchema>(opts?: StuckMutationsOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "ops.stuckMutations",
  "1 database onlyFailed minAgeSeconds limit databaseCol tableCol mutationIdCol commandCol createTimeCol partsToDoCol isDoneCol latestFailReasonCol",
  <S extends Schema = DynamicSchema>(opts: StuckMutationsOptions = {}): FrameFn<S, DynamicSchema> => {
    const database = requireOptionalString(opts.database, "ops.stuckMutations", "database");
    const onlyFailed = requireBool(opts.onlyFailed, false, "ops.stuckMutations", "onlyFailed");
    const minAgeSeconds =
      opts.minAgeSeconds !== undefined ? requireNonNegNumber(opts.minAgeSeconds, "ops.stuckMutations", "minAgeSeconds") : undefined;
    const limit = requirePositiveInt(opts.limit, "ops.stuckMutations", "limit");

    const dbCol = ident(opts.databaseCol ?? "database");
    const tblCol = ident(opts.tableCol ?? "table");
    const mutIdCol = ident(opts.mutationIdCol ?? "mutation_id");
    const cmdCol = ident(opts.commandCol ?? "command");
    const partsCol = ident(opts.partsToDoCol ?? "parts_to_do");
    const doneCol = ident(opts.isDoneCol ?? "is_done");
    const failCol = ident(opts.latestFailReasonCol ?? "latest_fail_reason");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.stuckMutations", undefined, { serverOnly: true });
      const createCol = resolveTimeCol(frame, opts.createTimeCol, "create_time");
      requireCol(frame, dbCol, { caller: "ops.stuckMutations", label: "databaseCol" });
      requireCol(frame, tblCol, { caller: "ops.stuckMutations", label: "tableCol" });
      requireCol(frame, mutIdCol, { caller: "ops.stuckMutations", label: "mutationIdCol" });
      requireCol(frame, cmdCol, { caller: "ops.stuckMutations", label: "commandCol" });
      requireTemporalCol(frame, createCol, "ops.stuckMutations", "createTimeCol");
      requireCol(frame, partsCol, { numeric: true, caller: "ops.stuckMutations", label: "partsToDoCol" });
      requireCol(frame, doneCol, { caller: "ops.stuckMutations", label: "isDoneCol" });
      requireCol(frame, failCol, { caller: "ops.stuckMutations", label: "latestFailReasonCol" });

      let out = (frame as Frame<S>)
        .untyped()
        .filter((r) => {
          const preds: Expr<TBool, boolean>[] = [r[doneCol]!.cast(t.Int64).eq(0)];
          if (database !== undefined) preds.push(r[dbCol]!.cast(t.String).eq(database));
          if (onlyFailed) preds.push(r[failCol]!.cast(t.String).ne(""));
          return preds.reduce((acc, p) => acc.and(p));
        })
        .untyped()
        .select((r) => ({
          database: r[dbCol]!,
          table: r[tblCol]!,
          mutation_id: r[mutIdCol]!,
          create_time: r[createCol]!,
          parts_to_do: r[partsCol]!,
          age_seconds: now().dt.diff(r[createCol]! as never, "s"),
          latest_fail_reason: r[failCol]!,
          command: r[cmdCol]!,
        }))
        .untyped();

      if (minAgeSeconds !== undefined) {
        out = out.filter((r) => r["age_seconds"]!.cast(t.Float64).ge(minAgeSeconds)).untyped();
      }

      out = out
        .withRoles({
          measures: Object.freeze([
            Object.freeze(["age_seconds", nonAdditiveRole("Mutation elapsed age cannot be summed across mutations.")] as const),
          ]),
        })
        .untyped();

      out = sortBySpecs(out, [desc("parts_to_do"), desc("age_seconds"), asc("database"), asc("table"), asc("mutation_id")]);
      if (limit !== undefined) out = out.limit(limit).untyped();
      return out;
    }) as FrameFn<S, DynamicSchema>;
  },
);

// ---------------------------------------------------------------------------
// 7. Active Background Merges (`activeMerges`)
// ---------------------------------------------------------------------------

/**
 * Inspect `system.merges` (`database`, `table`, `elapsed`, `progress`, `num_parts`,
 * `total_size_bytes_compressed`, `memory_usage`, `is_mutation`), sorted by `elapsed` descending.
 */
export const activeMerges: <S extends Schema = DynamicSchema>(opts?: ActiveMergesOptions) => FrameFn<S, DynamicSchema> = /* @__PURE__ */ takes(
  "ops.activeMerges",
  "1 database table onlyMutations minElapsed limit databaseCol tableCol elapsedCol progressCol numPartsCol totalSizeBytesCol memoryUsageCol isMutationCol",
  <S extends Schema = DynamicSchema>(opts: ActiveMergesOptions = {}): FrameFn<S, DynamicSchema> => {
    const database = requireOptionalString(opts.database, "ops.activeMerges", "database");
    const table = requireOptionalString(opts.table, "ops.activeMerges", "table");
    const onlyMutations = requireBool(opts.onlyMutations, false, "ops.activeMerges", "onlyMutations");
    const minElapsed =
      opts.minElapsed !== undefined ? requireNonNegNumber(opts.minElapsed, "ops.activeMerges", "minElapsed") : undefined;
    const limit = requirePositiveInt(opts.limit, "ops.activeMerges", "limit");

    const dbCol = ident(opts.databaseCol ?? "database");
    const tblCol = ident(opts.tableCol ?? "table");
    const elapsedCol = ident(opts.elapsedCol ?? "elapsed");
    const progressCol = ident(opts.progressCol ?? "progress");
    const numPartsCol = ident(opts.numPartsCol ?? "num_parts");
    const sizeCol = ident(opts.totalSizeBytesCol ?? "total_size_bytes_compressed");
    const memCol = ident(opts.memoryUsageCol ?? "memory_usage");
    const isMutCol = ident(opts.isMutationCol ?? "is_mutation");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.activeMerges", undefined, { serverOnly: true });
      requireCol(frame, dbCol, { caller: "ops.activeMerges", label: "databaseCol" });
      requireCol(frame, tblCol, { caller: "ops.activeMerges", label: "tableCol" });
      requireCol(frame, elapsedCol, { numeric: true, caller: "ops.activeMerges", label: "elapsedCol" });
      requireCol(frame, progressCol, { numeric: true, caller: "ops.activeMerges", label: "progressCol" });
      requireCol(frame, numPartsCol, { numeric: true, caller: "ops.activeMerges", label: "numPartsCol" });
      requireCol(frame, sizeCol, { numeric: true, caller: "ops.activeMerges", label: "totalSizeBytesCol" });
      requireCol(frame, memCol, { numeric: true, caller: "ops.activeMerges", label: "memoryUsageCol" });
      requireCol(frame, isMutCol, { caller: "ops.activeMerges", label: "isMutationCol" });

      let cur = (frame as Frame<S>).untyped();
      if (database !== undefined || table !== undefined || onlyMutations || minElapsed !== undefined) {
        cur = cur
          .filter((r) => {
            const preds: Expr<TBool, boolean>[] = [];
            if (database !== undefined) preds.push(r[dbCol]!.cast(t.String).eq(database));
            if (table !== undefined) preds.push(r[tblCol]!.cast(t.String).eq(table));
            if (onlyMutations) preds.push(r[isMutCol]!.cast(t.Int64).eq(1));
            if (minElapsed !== undefined) preds.push(r[elapsedCol]!.cast(t.Float64).ge(minElapsed));
            return preds.reduce((acc, p) => acc.and(p));
          })
          .untyped();
      }

      let out = cur
        .select((r) => ({
          database: r[dbCol]!,
          table: r[tblCol]!,
          elapsed: r[elapsedCol]!,
          progress: r[progressCol]!,
          num_parts: r[numPartsCol]!,
          total_size_bytes_compressed: r[sizeCol]!,
          memory_usage: r[memCol]!,
          is_mutation: r[isMutCol]!,
        }))
        .untyped()
        .withRoles({
          measures: Object.freeze([
            Object.freeze(["elapsed", nonAdditiveRole("Merge elapsed wall-clock seconds cannot be summed.")] as const),
            Object.freeze(["progress", nonAdditiveRole("Merge completion fraction cannot be summed or averaged.")] as const),
          ]),
        })
        .untyped();

      out = sortBySpecs(out, [desc("elapsed"), desc("total_size_bytes_compressed"), asc("database"), asc("table")]);
      if (limit !== undefined) out = out.limit(limit).untyped();
      return out;
    }) as FrameFn<S, DynamicSchema>;
  },
);

/** ClickHouse `system.*` operational diagnostics pack (`@chdf/chdf/packs/ops`). */
export const ops: OpsNamespace = /* @__PURE__ */ Object.freeze({
  queryLogSummary,
  slowQueries,
  fullScanQueries,
  partHealth,
  columnCompression,
  stuckMutations,
  activeMerges,
});
