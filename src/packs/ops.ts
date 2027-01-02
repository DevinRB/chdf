// ClickHouse `system.*` operational diagnostics pack (`@chdf/chdf/packs/ops`, §3.2, §5.6; #424, decision 0140).
//
// 14 synchronous pure functions expanding eagerly to core chdf Expr, Agg, Roles, and Frame nodes over
// standard ClickHouse operational tables (`system.query_log`, `system.parts`, `system.columns`,
// `system.parts_columns`, `system.mutations`, `system.merges`, `system.replicas`, `system.disks`,
// `system.dictionaries`, `system.processes`, `system.errors`), plus the async L8-parameterized
// `sealedQueryStats()` helper:
// - Query log hotspot & latency rollups (`queryLogSummary`, grouping by `normalized_query_hash`, extracted `chdf_plan_hash`, or `user`)
// - Slow / heavy query detection (`slowQueries`)
// - Low-selectivity full-scan detection (`fullScanQueries`)
// - MergeTree active part health & part-explosion warnings (`partHealth`)
// - Column storage & compression efficiency with table share via `.over()` (`columnCompression`)
// - Active / failing / stuck mutations (`stuckMutations`)
// - Active background merges & mutation merges (`activeMerges`)
// - Refreshable MV, replica, disk/cache, and dictionary health (`refreshableViewHealth`, `replicaHealth`, `diskCacheHealth`, `dictionaryHealth`)
// - Live queries & server error rollups (`liveQueries`, `queryErrors`)
//
// For multi-node / ClickHouse Cloud deployments, wrap `system.query_log` with `clusterAllReplicas`:
//   `conn.query(sql\`SELECT * FROM clusterAllReplicas('default', system.query_log)\`).pipe(ops.queryLogSummary({ window: "1h" }))`
// (`initialOnly` defaults to `true` when `is_initial_query` is present so distributed queries aren't double-counted).
//
// Zero runtime dependencies, zero prototype patching, zero custom IR nodes, and zero `fn.*` escape hatches:
// every plan produced by the 14 synchronous `@chdf/chdf/packs/ops` builders round-trips through `loadPlan(..., { mode: "safe" })`,
// and `sealedQueryStats()` binds string filters via typed L8 parameters.

import type * as C from "../../spec/contracts.ts";
import type {
  AnyFrame,
  AsSchema,
  ColType,
  CountCol,
  DynamicSchema,
  Expr,
  FixedDurationInput,
  Frame,
  FrameFn,
  Schema,
  Simplify,
  SumCol,
  TBool,
  TFloat,
  TInt,
  TStr,
  TypeSpecs,
} from "../../spec/contracts.ts";
import { ident, illFormed } from "../classify.ts";
import { fail } from "../errors.ts";
import { ago as agoImpl, ascSpec, count as countImpl, descSpec, literal, now as nowImpl, rawSql, relativeDate, when as whenImpl, zoneOf } from "../expr.ts";
import { takes } from "../takes.ts";
import { t as tImpl, type RType } from "../types.ts";
import { fixedDuration } from "../value.ts";
import { dualFrame, requireCol, requireFrame } from "./_cols.ts";
import {
  DAY_NS,
  additiveRole,
  dedupeCols,
  frameColsOf,
  nonAdditiveRole,
  optionalCol,
  ratioRole,
  requireBool,
  requireNonNegNumber,
  requireOptionalString,
  requirePositiveInt,
  requirePositiveWindow,
  requireTemporalCol,
  resolveApproxQuantiles,
  resolveSingleEntityCol,
  resolveTimeAlias,
  resolveTimeCol,
  sortBySpecs,
  withOptionalRoles,
} from "./_shared.ts";
import type {
  FrameLike,
  KeysOf,
  PackAggSchema,
  QuantileCols,
  SameFrame,
  SchemaOfFrame,
  SingleEntityKeyOfFrame,
} from "./_types.ts";

const t = tImpl as unknown as TypeSpecs;
const count = countImpl as unknown as typeof C.count;
const lit = literal as unknown as typeof C.lit;
const when = whenImpl as unknown as typeof C.when;
const asc = ascSpec as unknown as typeof C.asc;
const desc = descSpec as unknown as typeof C.desc;
const ago = agoImpl as unknown as typeof C.ago;
const now = nowImpl as unknown as typeof C.now;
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

export interface QueryLogSummaryOptions<
  By extends "hash" | "chdf" | "user" | string | readonly string[] = "hash",
  Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
  Hash extends string = "normalized_query_hash",
  User extends string | undefined = undefined,
> {
  /** Optional relative lookback window (e.g. `"1h"`, `"24h"`, `"7d"`) applied to `event_time >= ago(window)` (and `event_date` primary-key pruning when present). */
  readonly window?: FixedDurationInput;
  /** Restrict to chdf-issued queries whose `log_comment` starts with `"chdf:"` (default `false`). */
  readonly chdfOnly?: boolean;
  /** Grouping preset (`"hash"` -> `normalized_query_hash`, `"chdf"` -> extracted `chdf_plan_hash`, `"user"` -> `user`) or custom column(s). Default `"hash"`. */
  readonly by?: By;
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
  readonly quantiles?: Quantiles;
  /** When `true`, uses ClickHouse approximate quantiles (`quantile(..., { approx: true })`). */
  readonly approx?: boolean;
  /** Query log event type column name (default `"type"`). */
  readonly type?: string;
  /** Query timestamp column name (alias `on`; default `"event_time"`, or annotated `eventTime` role). */
  readonly time?: string;
  /** Alias for `time`: query timestamp column name (default `"event_time"`, or annotated `eventTime` role). */
  readonly on?: string;
  /** Normalized query hash column name (default `"normalized_query_hash"`). */
  readonly hash?: Hash;
  /** Query duration in milliseconds column name (default `"query_duration_ms"`). */
  readonly durationMs?: string;
  /** Rows read column name (default `"read_rows"`). */
  readonly readRows?: string;
  /** Bytes read column name (default `"read_bytes"`). */
  readonly readBytes?: string;
  /** Memory usage bytes column name (default `"memory_usage"`). */
  readonly memoryUsage?: string;
  /** Query user column name (default `"user"`). */
  readonly user?: User;
  /** Query `log_comment` column name (default `"log_comment"`). */
  readonly logComment?: string;
  /** Exception code column name (defaults to `"exception_code"` when present on schema). */
  readonly exceptionCode?: string;
}

export interface SlowQueriesOptions<
  Time extends string | undefined = undefined,
  QueryId extends string = "query_id",
  User extends string | undefined = undefined,
  DurationMs extends string = "query_duration_ms",
  ReadRows extends string = "read_rows",
  ReadBytes extends string = "read_bytes",
  MemoryUsage extends string = "memory_usage",
  LogComment extends string = "log_comment",
  Query extends string = "query",
> {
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
  readonly time?: Time;
  /** Alias for `time`: query timestamp column name (default `"event_time"`, or annotated `eventTime` role). */
  readonly on?: Time;
  readonly queryId?: QueryId;
  readonly user?: User;
  readonly durationMs?: DurationMs;
  readonly readRows?: ReadRows;
  readonly readBytes?: ReadBytes;
  readonly memoryUsage?: MemoryUsage;
  readonly logComment?: LogComment;
  readonly query?: Query;
}

export interface FullScanQueriesOptions<
  Time extends string | undefined = undefined,
  QueryId extends string = "query_id",
  User extends string | undefined = undefined,
  DurationMs extends string = "query_duration_ms",
  ReadRows extends string = "read_rows",
  ResultRows extends string = "result_rows",
  ReadBytes extends string = "read_bytes",
  LogComment extends string = "log_comment",
  Query extends string = "query",
> {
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
  readonly time?: Time;
  /** Alias for `time`: query timestamp column name (default `"event_time"`, or annotated `eventTime` role). */
  readonly on?: Time;
  readonly queryId?: QueryId;
  readonly user?: User;
  readonly durationMs?: DurationMs;
  readonly readRows?: ReadRows;
  readonly readBytes?: ReadBytes;
  readonly resultRows?: ResultRows;
  readonly logComment?: LogComment;
  readonly query?: Query;
}

export interface PartHealthOptions<
  Db extends string = "database",
  Tbl extends string = "table",
> {
  /** Optional database name filter (e.g. `"default"`). */
  readonly database?: string;
  /** Active-part threshold flagging `part_explosion_warning` (default `300`). */
  readonly warnParts?: number;
  /** Return only tables meeting `active_parts >= warnParts` (default `false`). */
  readonly onlyWarnings?: boolean;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly databaseCol?: Db;
  readonly tableCol?: Tbl;
  readonly activeCol?: string;
  readonly rowsCol?: string;
  readonly bytesOnDiskCol?: string;
  readonly uncompressedBytesCol?: string;
  readonly partTypeCol?: string;
}

export interface ColumnCompressionOptions<
  Db extends string = "database",
  Tbl extends string = "table",
  Name extends string | undefined = undefined,
  Type extends string = "type",
> {
  /** Optional database name filter. */
  readonly database?: string;
  /** Optional table name filter. */
  readonly table?: string;
  /** Optional minimum `data_compressed_bytes` filter (default `0`). */
  readonly minBytes?: number;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly databaseCol?: Db;
  readonly tableCol?: Tbl;
  readonly nameCol?: Name;
  readonly typeCol?: Type;
  readonly compressedBytesCol?: string;
  readonly uncompressedBytesCol?: string;
}

export interface StuckMutationsOptions<
  Db extends string = "database",
  Tbl extends string = "table",
  MutId extends string = "mutation_id",
  CreateTime extends string | undefined = undefined,
  PartsToDo extends string = "parts_to_do",
  FailReason extends string = "latest_fail_reason",
  Cmd extends string = "command",
> {
  /** Optional database name filter. */
  readonly database?: string;
  /** Return only mutations with a non-empty `latest_fail_reason` (default `false`). */
  readonly onlyFailed?: boolean;
  /** Optional minimum mutation age in seconds (`age_seconds >= minAgeSeconds`). */
  readonly minAgeSeconds?: number;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly databaseCol?: Db;
  readonly tableCol?: Tbl;
  readonly mutationIdCol?: MutId;
  readonly commandCol?: Cmd;
  readonly createTimeCol?: CreateTime;
  /** Alias for `createTimeCol`: mutation creation timestamp column name (default `"create_time"`, or annotated `eventTime` role). */
  readonly on?: CreateTime;
  readonly partsToDoCol?: PartsToDo;
  readonly isDoneCol?: string;
  readonly latestFailReasonCol?: FailReason;
}

export interface ActiveMergesOptions<
  Db extends string = "database",
  Tbl extends string = "table",
  Elapsed extends string = "elapsed",
  Progress extends string = "progress",
  NumParts extends string = "num_parts",
  CompBytes extends string = "total_size_bytes_compressed",
  Mem extends string = "memory_usage",
  IsMut extends string = "is_mutation",
> {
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
  readonly databaseCol?: Db;
  readonly tableCol?: Tbl;
  readonly elapsedCol?: Elapsed;
  readonly progressCol?: Progress;
  readonly numPartsCol?: NumParts;
  readonly totalSizeBytesCol?: CompBytes;
  readonly memoryUsageCol?: Mem;
  readonly isMutationCol?: IsMut;
}

export interface RefreshableViewHealthOptions<
  Db extends string = "database",
  View extends string = "view",
  Status extends string = "status",
  LastSuccessTime extends string = "last_success_time",
  NextRefreshTime extends string = "next_refresh_time",
  Exc extends string = "exception",
  Progress extends string = "progress",
> {
  /** Optional database name filter. */
  readonly database?: string;
  /** Optional view name filter. */
  readonly view?: string;
  /** Return only unhealthy views (non-empty `exception`, `last_refresh_result == "Error"`, overdue `next_refresh_time`, or `MissingDependencies`). Default `false`. */
  readonly onlyUnhealthy?: boolean;
  /** Return only views with a failed refresh (`exception != ""` or `last_refresh_result == "Error"`). Default `false`. */
  readonly onlyFailed?: boolean;
  /** Grace period in seconds past `next_refresh_time` before setting `is_overdue = true` (default `0`). */
  readonly overdueGraceSeconds?: number;
  /** Optional staleness filter: return views where `last_success_age_s >= maxAgeSeconds` or `last_success_time IS NULL`. */
  readonly maxAgeSeconds?: number;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly databaseCol?: Db;
  readonly viewCol?: View;
  readonly statusCol?: Status;
  /** Optional `last_refresh_result` column (auto-detected if present; otherwise derived from `exception`/`last_success_time`). */
  readonly lastRefreshResultCol?: string;
  readonly lastSuccessTimeCol?: LastSuccessTime;
  /** Optional `last_success_duration_ms` column (auto-detected if present; otherwise `NULL`). */
  readonly lastSuccessDurationMsCol?: string;
  readonly nextRefreshTimeCol?: NextRefreshTime;
  readonly exceptionCol?: Exc;
  /** Optional `retry` column (auto-detected if present; otherwise `0`). */
  readonly retryCol?: string;
  readonly progressCol?: Progress;
}

type OpsOptionalDefaultKey<S extends Schema, Explicit extends string | undefined, Fallback extends string> =
  [Explicit] extends [undefined]
    ? Fallback extends keyof S
      ? Fallback
      : string
    : [Explicit] extends [string]
      ? Explicit
      : string;

type OpsColStatus<S extends Schema, K extends string> =
  string extends K ? "ERR" : K extends keyof S ? "OK" : "ERR";

type OpsSelectSchema<S extends Schema, Map extends Record<string, string>> =
  string extends keyof S
    ? DynamicSchema
    : "ERR" extends OpsColStatus<S, Map[keyof Map]>
      ? DynamicSchema
      : AsSchema<Simplify<{ readonly [Out in keyof Map]: S[Extract<Map[Out], keyof S>] }>>;

type ColumnCompressionNameKey<S extends Schema, Name extends string | undefined> =
  [Name] extends [undefined]
    ? ("column_data_compressed_bytes" | "column" | "active") extends keyof S
      ? "column"
      : "name"
    : [Name] extends [string]
      ? Name
      : string;

type QueryLogMetrics<Quantiles extends readonly number[]> = {
  readonly executions: CountCol;
  readonly total_duration_ms: ColType<TFloat, false>;
} & QuantileCols<Quantiles, "p", "_ms"> & {
  readonly total_read_rows: ColType<TFloat, false>;
  readonly total_read_bytes: ColType<TFloat, false>;
  readonly peak_memory_bytes: ColType<TFloat, true>;
  readonly error_count: CountCol;
  readonly avg_read_rows: ColType<TFloat, false>;
  readonly error_rate: ColType<TFloat, false>;
};

export type QueryLogSummarySchema<
  S extends Schema,
  By extends "hash" | "chdf" | "user" | string | readonly string[] = "hash",
  Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
  Hash extends string = "normalized_query_hash",
  User extends string | undefined = undefined,
  SingleEK extends string = never,
> = [By] extends ["chdf"]
  ? PackAggSchema<
      S,
      never,
      { readonly chdf_plan_hash: ColType<TStr, true> } & QueryLogMetrics<Quantiles>
    >
  : [By] extends ["hash"]
    ? PackAggSchema<S, Hash, QueryLogMetrics<Quantiles>, ColType<TInt<64, false>, false>>
    : [By] extends ["user"]
      ? PackAggSchema<
          S,
          [User] extends [undefined]
            ? [keyof S & SingleEK] extends [never]
              ? OpsOptionalDefaultKey<S, User, "user">
              : keyof S & SingleEK
            : OpsOptionalDefaultKey<S, User, "user">,
          QueryLogMetrics<Quantiles>,
          ColType<TStr, false>
        >
      : PackAggSchema<S, KeysOf<By>, QueryLogMetrics<Quantiles>, ColType<TStr, false>>;

export type SlowQueriesSchema<
  S extends Schema,
  Time extends string | undefined = undefined,
  QueryId extends string = "query_id",
  User extends string | undefined = undefined,
  DurationMs extends string = "query_duration_ms",
  ReadRows extends string = "read_rows",
  ReadBytes extends string = "read_bytes",
  MemoryUsage extends string = "memory_usage",
  LogComment extends string = "log_comment",
  Query extends string = "query",
> = OpsSelectSchema<
  S,
  {
    readonly event_time: OpsOptionalDefaultKey<S, Time, "event_time">;
    readonly query_id: QueryId;
    readonly user: OpsOptionalDefaultKey<S, User, "user">;
    readonly query_duration_ms: DurationMs;
    readonly read_rows: ReadRows;
    readonly read_bytes: ReadBytes;
    readonly memory_usage: MemoryUsage;
    readonly log_comment: LogComment;
    readonly query: Query;
  }
>;

export type FullScanQueriesSchema<
  S extends Schema,
  Time extends string | undefined = undefined,
  QueryId extends string = "query_id",
  User extends string | undefined = undefined,
  DurationMs extends string = "query_duration_ms",
  ReadRows extends string = "read_rows",
  ResultRows extends string = "result_rows",
  ReadBytes extends string = "read_bytes",
  LogComment extends string = "log_comment",
  Query extends string = "query",
> = OpsSelectSchema<
  S,
  {
    readonly event_time: OpsOptionalDefaultKey<S, Time, "event_time">;
    readonly query_id: QueryId;
    readonly user: OpsOptionalDefaultKey<S, User, "user">;
    readonly query_duration_ms: DurationMs;
    readonly read_rows: ReadRows;
    readonly result_rows: ResultRows;
    readonly read_bytes: ReadBytes;
    readonly log_comment: LogComment;
    readonly query: Query;
  }
> extends infer P extends Schema
  ? string extends keyof P
    ? DynamicSchema
    : AsSchema<
        Simplify<
          P & {
            readonly selectivity: ColType<TFloat, false>;
            readonly scan_ratio: ColType<TFloat, false>;
          }
        >
      >
  : DynamicSchema;

type OpsSumCol<S extends Schema, K extends string> = K extends keyof S ? SumCol<S, K> : ColType<TInt<64, false>, false>;

type ColumnCompressionCompKey<S extends Schema> =
  ("column_data_compressed_bytes" | "column" | "active") extends keyof S
    ? "column_data_compressed_bytes"
    : "data_compressed_bytes";

type ColumnCompressionUncompKey<S extends Schema> =
  ("column_data_compressed_bytes" | "column" | "active") extends keyof S
    ? "column_data_uncompressed_bytes"
    : "data_uncompressed_bytes";

export type PartHealthSchema<
  S extends Schema,
  Db extends string = "database",
  Tbl extends string = "table",
> = PackAggSchema<
  S,
  Db | Tbl,
  {
    readonly active_parts: CountCol;
    readonly total_rows: OpsSumCol<S, "rows">;
    readonly bytes_on_disk: OpsSumCol<S, "bytes_on_disk">;
    readonly uncompressed_bytes: OpsSumCol<S, "data_uncompressed_bytes">;
    readonly compact_parts: CountCol;
    readonly wide_parts: CountCol;
    readonly compression_ratio: ColType<TFloat, false>;
    readonly avg_rows_per_part: ColType<TFloat, false>;
    readonly part_explosion_warning: ColType<TBool, false>;
  },
  ColType<TStr, false>
>;

export type ColumnCompressionSchema<
  S extends Schema,
  Db extends string = "database",
  Tbl extends string = "table",
  Name extends string | undefined = undefined,
  Type extends string = "type",
> = PackAggSchema<
  S,
  Db | Tbl | ColumnCompressionNameKey<S, Name> | Type,
  {
    readonly data_compressed_bytes: OpsSumCol<S, ColumnCompressionCompKey<S>>;
    readonly data_uncompressed_bytes: OpsSumCol<S, ColumnCompressionUncompKey<S>>;
    readonly compression_ratio: ColType<TFloat, false>;
    readonly pct_of_table_bytes: ColType<TFloat, false>;
  },
  ColType<TStr, false>
>;

export type StuckMutationsSchema<
  S extends Schema,
  Db extends string = "database",
  Tbl extends string = "table",
  MutId extends string = "mutation_id",
  CreateTime extends string | undefined = undefined,
  PartsToDo extends string = "parts_to_do",
  FailReason extends string = "latest_fail_reason",
  Cmd extends string = "command",
> = OpsSelectSchema<
  S,
  {
    readonly database: Db;
    readonly table: Tbl;
    readonly mutation_id: MutId;
    readonly create_time: OpsOptionalDefaultKey<S, CreateTime, "create_time">;
    readonly parts_to_do: PartsToDo;
    readonly latest_fail_reason: FailReason;
    readonly command: Cmd;
  }
> extends infer P extends Schema
  ? string extends keyof P
    ? DynamicSchema
    : AsSchema<Simplify<P & { readonly age_seconds: ColType<TFloat, false> }>>
  : DynamicSchema;

export type ActiveMergesSchema<
  S extends Schema,
  Db extends string = "database",
  Tbl extends string = "table",
  Elapsed extends string = "elapsed",
  Progress extends string = "progress",
  NumParts extends string = "num_parts",
  CompBytes extends string = "total_size_bytes_compressed",
  Mem extends string = "memory_usage",
  IsMut extends string = "is_mutation",
> = OpsSelectSchema<
  S,
  {
    readonly database: Db;
    readonly table: Tbl;
    readonly elapsed: Elapsed;
    readonly progress: Progress;
    readonly num_parts: NumParts;
    readonly total_size_bytes_compressed: CompBytes;
    readonly memory_usage: Mem;
    readonly is_mutation: IsMut;
  }
>;

export type RefreshableViewHealthSchema<
  S extends Schema,
  Db extends string = "database",
  View extends string = "view",
  Status extends string = "status",
  LastSuccessTime extends string = "last_success_time",
  NextRefreshTime extends string = "next_refresh_time",
  Exc extends string = "exception",
  Progress extends string = "progress",
> = OpsSelectSchema<
  S,
  {
    readonly database: Db;
    readonly view: View;
    readonly status: Status;
    readonly last_success_time: LastSuccessTime;
    readonly next_refresh_time: NextRefreshTime;
    readonly exception: Exc;
    readonly progress: Progress;
  }
> extends infer P extends Schema
  ? string extends keyof P
    ? DynamicSchema
    : AsSchema<
        Simplify<
          P & {
            readonly last_refresh_result: ColType<TStr, false>;
            readonly last_success_age_s: ColType<TFloat, true>;
            readonly last_success_duration_ms: ColType<TFloat, true>;
            readonly overdue_seconds: ColType<TFloat, true>;
            readonly is_overdue: ColType<TBool, false>;
            readonly retry: ColType<TInt<64, true>, false>;
            readonly is_unhealthy: ColType<TBool, false>;
          }
        >
      >
  : DynamicSchema;

type OpsOptField<
  S extends Schema,
  Explicit extends string | undefined,
  Default extends string,
  Out extends string,
  Val,
> = [Explicit] extends [string]
  ? { readonly [K in Out]: Val }
  : Default extends keyof S
    ? { readonly [K in Out]: Val }
    : {};

type OpsNullOf<
  S extends Schema,
  K extends string | undefined,
  Def extends string,
> = [K] extends [string]
  ? K extends keyof S ? S[K]["nullable"] : false
  : Def extends keyof S ? S[Def]["nullable"] : false;

type OpsOrNull<A extends boolean, B extends boolean> = true extends A | B ? true : false;

type OpsCastCol<
  S extends Schema,
  K extends string | undefined,
  Def extends string,
  T extends C.ValidType,
> = ColType<T, OpsNullOf<S, K, Def>>;

export interface ReplicaHealthOptions<
  Db extends string = "database",
  Tbl extends string = "table",
  FutureParts extends string | undefined = undefined,
  PartsToCheck extends string | undefined = undefined,
  InsertsInQueue extends string | undefined = undefined,
  MergesInQueue extends string | undefined = undefined,
  ZkExc extends string | undefined = undefined,
> {
  readonly maxDelaySeconds?: number;
  readonly maxQueueSize?: number;
  readonly onlyUnhealthy?: boolean;
  readonly limit?: number;
  readonly databaseCol?: Db;
  readonly tableCol?: Tbl;
  readonly isReadonlyCol?: string;
  readonly isSessionExpiredCol?: string;
  readonly futurePartsCol?: FutureParts;
  readonly partsToCheckCol?: PartsToCheck;
  readonly queueSizeCol?: string;
  readonly insertsInQueueCol?: InsertsInQueue;
  readonly mergesInQueueCol?: MergesInQueue;
  readonly absoluteDelayCol?: string;
  readonly totalReplicasCol?: string;
  readonly activeReplicasCol?: string;
  readonly zookeeperExceptionCol?: ZkExc;
}

export type ReplicaHealthSchema<
  S extends Schema = DynamicSchema,
  Db extends string = "database",
  Tbl extends string = "table",
  FutureParts extends string | undefined = undefined,
  PartsToCheck extends string | undefined = undefined,
  InsertsInQueue extends string | undefined = undefined,
  MergesInQueue extends string | undefined = undefined,
  ZkExc extends string | undefined = undefined,
> = string extends keyof S
  ? DynamicSchema
  : AsSchema<
      Simplify<
        {
          readonly database: Db extends keyof S ? S[Db] : ColType<TStr, false>;
          readonly table: Tbl extends keyof S ? S[Tbl] : ColType<TStr, false>;
          readonly is_readonly_flag: ColType<TBool, false>;
          readonly is_expired_flag: ColType<TBool, false>;
          readonly total_replicas: OpsCastCol<S, undefined, "total_replicas", TFloat>;
          readonly active_replicas: OpsCastCol<S, undefined, "active_replicas", TFloat>;
          readonly replica_ratio: ColType<TFloat, OpsNullOf<S, undefined, "active_replicas">>;
          readonly queue_size: OpsCastCol<S, undefined, "queue_size", TFloat>;
          readonly absolute_delay: OpsCastCol<S, undefined, "absolute_delay", TFloat>;
          readonly is_degraded: ColType<TBool, false>;
          readonly is_lagging: ColType<TBool, false>;
          readonly is_queue_high: ColType<TBool, false>;
          readonly is_unhealthy: ColType<TBool, false>;
        } &
          OpsOptField<S, FutureParts, "future_parts", "future_parts", OpsCastCol<S, FutureParts, "future_parts", TFloat>> &
          OpsOptField<S, PartsToCheck, "parts_to_check", "parts_to_check", OpsCastCol<S, PartsToCheck, "parts_to_check", TFloat>> &
          OpsOptField<S, InsertsInQueue, "inserts_in_queue", "inserts_in_queue", OpsCastCol<S, InsertsInQueue, "inserts_in_queue", TFloat>> &
          OpsOptField<S, MergesInQueue, "merges_in_queue", "merges_in_queue", OpsCastCol<S, MergesInQueue, "merges_in_queue", TFloat>> &
          OpsOptField<
            S,
            ZkExc,
            "zookeeper_exception",
            "zookeeper_exception",
            [ZkExc] extends [string]
              ? ZkExc extends keyof S ? S[ZkExc] : ColType<TStr, false>
              : "zookeeper_exception" extends keyof S ? S["zookeeper_exception"] : ColType<TStr, false>
          >
      >
    >;

export interface DiskCacheHealthOptions<
  Name extends string = "name",
  Type extends string | undefined = undefined,
  Unreserved extends string | undefined = undefined,
  KeepFree extends string | undefined = undefined,
  CacheHits extends string | undefined = undefined,
  CacheMisses extends string | undefined = undefined,
> {
  readonly minFreeRatio?: number;
  readonly onlyUnhealthy?: boolean;
  readonly limit?: number;
  readonly nameCol?: Name;
  readonly freeSpaceCol?: string;
  readonly totalSpaceCol?: string;
  readonly unreservedSpaceCol?: Unreserved;
  readonly keepFreeSpaceCol?: KeepFree;
  readonly typeCol?: Type;
  readonly cacheHitsCol?: CacheHits;
  readonly cacheMissesCol?: CacheMisses;
}

type HasBothCacheCols<
  S extends Schema,
  Hits extends string | undefined,
  Misses extends string | undefined,
> = ([Hits] extends [string] ? true : "cache_hits" extends keyof S ? true : false) extends true
  ? [Misses] extends [string] ? true : "cache_misses" extends keyof S ? true : false
  : false;

export type DiskCacheHealthSchema<
  S extends Schema = DynamicSchema,
  Name extends string = "name",
  Type extends string | undefined = undefined,
  Unreserved extends string | undefined = undefined,
  KeepFree extends string | undefined = undefined,
  CacheHits extends string | undefined = undefined,
  CacheMisses extends string | undefined = undefined,
> = string extends keyof S
  ? DynamicSchema
  : AsSchema<
      Simplify<
        {
          readonly name: Name extends keyof S ? S[Name] : ColType<TStr, false>;
          readonly free_space: OpsCastCol<S, undefined, "free_space", TFloat>;
          readonly total_space: OpsCastCol<S, undefined, "total_space", TFloat>;
          readonly used_space: ColType<TFloat, OpsOrNull<OpsNullOf<S, undefined, "total_space">, OpsNullOf<S, undefined, "free_space">>>;
          readonly free_ratio: ColType<TFloat, true>;
          readonly used_ratio: ColType<TFloat, true>;
          readonly is_low_space: ColType<TBool, false>;
        } &
          OpsOptField<
            S,
            Type,
            "type",
            "type",
            [Type] extends [string]
              ? Type extends keyof S ? S[Type] : ColType<TStr, false>
              : "type" extends keyof S ? S["type"] : ColType<TStr, false>
          > &
          OpsOptField<S, Unreserved, "unreserved_space", "unreserved_space", OpsCastCol<S, Unreserved, "unreserved_space", TFloat>> &
          OpsOptField<S, Unreserved, "unreserved_space", "unreserved_ratio", ColType<TFloat, true>> &
          OpsOptField<S, KeepFree, "keep_free_space", "keep_free_space", OpsCastCol<S, KeepFree, "keep_free_space", TFloat>> &
          (HasBothCacheCols<S, CacheHits, CacheMisses> extends true
            ? {
                readonly cache_hits: OpsCastCol<S, CacheHits, "cache_hits", TFloat>;
                readonly cache_misses: OpsCastCol<S, CacheMisses, "cache_misses", TFloat>;
                readonly cache_hit_ratio: ColType<TFloat, true>;
              }
            : {})
      >
    >;

export interface DictionaryHealthOptions<
  Db extends string = "database",
  Name extends string = "name",
  LoadFactor extends string | undefined = undefined,
  LoadingDuration extends string | undefined = undefined,
  LastUpdate extends string | undefined = undefined,
> {
  readonly staleAfterSeconds?: number;
  readonly onlyUnhealthy?: boolean;
  readonly limit?: number;
  readonly databaseCol?: Db;
  readonly nameCol?: Name;
  readonly statusCol?: string;
  readonly bytesAllocatedCol?: string;
  readonly elementCountCol?: string;
  readonly loadFactorCol?: LoadFactor;
  readonly loadingDurationCol?: LoadingDuration;
  readonly lastUpdateCol?: LastUpdate;
  readonly lastExceptionCol?: string;
}

export type DictionaryHealthSchema<
  S extends Schema = DynamicSchema,
  Db extends string = "database",
  Name extends string = "name",
  LoadFactor extends string | undefined = undefined,
  LoadingDuration extends string | undefined = undefined,
  LastUpdate extends string | undefined = undefined,
> = string extends keyof S
  ? DynamicSchema
  : AsSchema<
      Simplify<
        {
          readonly database: Db extends keyof S ? S[Db] : ColType<TStr, false>;
          readonly name: Name extends keyof S ? S[Name] : ColType<TStr, false>;
          readonly status: OpsCastCol<S, undefined, "status", TStr>;
          readonly is_loaded: ColType<TBool, false>;
          readonly has_exception: ColType<TBool, false>;
          readonly bytes_allocated: OpsCastCol<S, undefined, "bytes_allocated", TFloat>;
          readonly allocated_mib: OpsCastCol<S, undefined, "bytes_allocated", TFloat>;
          readonly element_count: OpsCastCol<S, undefined, "element_count", TFloat>;
          readonly avg_bytes_per_element: ColType<TFloat, true>;
          readonly last_exception: OpsCastCol<S, undefined, "last_exception", TStr>;
          readonly is_stale: ColType<TBool, false>;
          readonly is_unhealthy: ColType<TBool, false>;
        } &
          OpsOptField<S, LoadFactor, "load_factor", "load_factor", OpsCastCol<S, LoadFactor, "load_factor", TFloat>> &
          OpsOptField<S, LoadingDuration, "loading_duration", "loading_duration", OpsCastCol<S, LoadingDuration, "loading_duration", TFloat>> &
          OpsOptField<
            S,
            LastUpdate,
            "last_successful_update_time",
            "last_successful_update_time",
            [LastUpdate] extends [string]
              ? LastUpdate extends keyof S ? S[LastUpdate] : ColType<TStr, true>
              : "last_successful_update_time" extends keyof S ? S["last_successful_update_time"] : ColType<TStr, true>
          > &
          OpsOptField<S, LastUpdate, "last_successful_update_time", "last_update_age_s", ColType<TFloat, true>>
      >
    >;

export interface LiveQueriesOptions<
  QueryId extends string = "query_id",
  User extends string = "user",
  Query extends string = "query",
  CurrentDb extends string | undefined = undefined,
  ClientName extends string | undefined = undefined,
  Hash extends string | undefined = undefined,
> {
  /** Minimum elapsed seconds filter (`elapsed >= minElapsedSeconds`). */
  readonly minElapsedSeconds?: number;
  /** Exclude internal queries (`is_internal = 0`) when `is_internal` is present (default `true`). */
  readonly excludeInternal?: boolean;
  /** Elapsed-seconds threshold setting `is_slow = true` (default `10`). */
  readonly warnElapsedSeconds?: number;
  /** Memory-bytes threshold setting `is_high_memory = true` (default `1_073_741_824` = 1 GiB). */
  readonly warnMemoryBytes?: number;
  /** Return only warning rows (`is_slow || is_high_memory || is_cancelled_flag`, default `false`). */
  readonly onlyWarnings?: boolean;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly queryIdCol?: QueryId;
  readonly userCol?: User;
  readonly queryCol?: Query;
  readonly elapsedCol?: string;
  readonly readRowsCol?: string;
  readonly readBytesCol?: string;
  readonly memoryUsageCol?: string;
  readonly peakMemoryUsageCol?: string;
  readonly isCancelledCol?: string;
  readonly isInternalCol?: string;
  readonly currentDatabaseCol?: CurrentDb;
  readonly clientNameCol?: ClientName;
  readonly normalizedQueryHashCol?: Hash;
}

export type LiveQueriesSchema<
  S extends Schema = DynamicSchema,
  QueryId extends string = "query_id",
  User extends string = "user",
  Query extends string = "query",
  CurrentDb extends string | undefined = undefined,
  ClientName extends string | undefined = undefined,
  Hash extends string | undefined = undefined,
> = string extends keyof S
  ? DynamicSchema
  : AsSchema<
      Simplify<
        {
          readonly query_id: QueryId extends keyof S ? S[QueryId] : ColType<TStr, false>;
          readonly user: User extends keyof S ? S[User] : ColType<TStr, false>;
          readonly query: Query extends keyof S ? S[Query] : ColType<TStr, false>;
          readonly elapsed: OpsCastCol<S, undefined, "elapsed", TFloat>;
          readonly read_rows: OpsCastCol<S, undefined, "read_rows", TFloat>;
          readonly read_bytes: OpsCastCol<S, undefined, "read_bytes", TFloat>;
          readonly memory_usage: OpsCastCol<S, undefined, "memory_usage", TFloat>;
          readonly peak_memory_usage: OpsCastCol<S, undefined, "peak_memory_usage", TFloat>;
          readonly is_cancelled_flag: ColType<TBool, false>;
          readonly is_slow: ColType<TBool, false>;
          readonly is_high_memory: ColType<TBool, false>;
          readonly is_warning: ColType<TBool, false>;
        } &
          OpsOptField<S, CurrentDb, "current_database", "current_database", OpsCastCol<S, CurrentDb, "current_database", TStr>> &
          OpsOptField<S, ClientName, "client_name", "client_name", OpsCastCol<S, ClientName, "client_name", TStr>> &
          OpsOptField<S, Hash, "normalized_query_hash", "normalized_query_hash", OpsCastCol<S, Hash, "normalized_query_hash", TStr>>
      >
    >;

export interface QueryErrorsOptions<
  Name extends string = "name",
  LastErrorTime extends string = "last_error_time",
  LastErrorMessage extends string = "last_error_message",
> {
  /** Optional relative lookback window (e.g. `"1h"`, `"24h"`) filtering `last_error_time >= ago(window)`. */
  readonly window?: FixedDurationInput;
  /** Minimum error count filter (`value >= minCount`, default `1`). */
  readonly minCount?: number;
  /** Include remote replica errors (`remote != 0`, default `true`). */
  readonly includeRemote?: boolean;
  /** Optional positive integer row limit. */
  readonly limit?: number;
  readonly nameCol?: Name;
  readonly codeCol?: string;
  readonly valueCol?: string;
  readonly lastErrorTimeCol?: LastErrorTime;
  readonly lastErrorMessageCol?: LastErrorMessage;
  readonly remoteCol?: string;
}

export type QueryErrorsSchema<
  S extends Schema = DynamicSchema,
  Name extends string = "name",
  LastErrorTime extends string = "last_error_time",
  LastErrorMessage extends string = "last_error_message",
> = string extends keyof S
  ? DynamicSchema
  : AsSchema<
      Simplify<{
        readonly name: Name extends keyof S ? S[Name] : ColType<TStr, false>;
        readonly code: OpsCastCol<S, undefined, "code", TInt<64, true>>;
        readonly count: OpsCastCol<S, undefined, "value", TFloat>;
        readonly last_error_time: LastErrorTime extends keyof S ? S[LastErrorTime] : ColType<TStr, false>;
        readonly last_error_message: LastErrorMessage extends keyof S ? S[LastErrorMessage] : ColType<TStr, false>;
        readonly is_remote: ColType<TBool, false>;
        readonly age_seconds: ColType<TFloat, true>;
        readonly is_recent: ColType<TBool, false>;
      }>
    >;

export interface SealedQueryStatsOptions {
  /** Relative lookback window (e.g. `"15m"`, `"1h"`, `"24h"`). Default `"1h"`. */
  readonly window?: FixedDurationInput;
  /** Maximum number of `(queryId, hash)` rows returned (default `50`). */
  readonly limit?: number;
  /** Source table (default `"system.query_log"`). Accepts `"table"` or `"database.table"`. */
  readonly table?: string;
  /** Optional filter matching `queryId` (falling back to legacy `endpoint`). */
  readonly queryId?: string;
  /** Optional filter matching the sealed query SHA-256 `hash`. */
  readonly hash?: string;
  /** Restrict to `is_initial_query = 1` (default `true`). Set `false` for fixtures lacking `is_initial_query`. */
  readonly initialOnly?: boolean;
  /** Use approximate ClickHouse `quantile()` instead of `quantileExact()` (default `true`). */
  readonly approx?: boolean;
}

export interface SealedQueryStatRow {
  readonly queryId: string;
  readonly hash: string;
  readonly requests: number;
  readonly rps: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly totalReadRows: number;
  readonly totalReadBytes: number;
  readonly errors: number;
}

export interface SealedQueryStatsResult {
  readonly rows: readonly SealedQueryStatRow[];
  readonly windowSeconds: number;
  readonly sql: string;
}

export interface OpsNamespace {
  readonly queryLogSummary: typeof queryLogSummary;
  readonly slowQueries: typeof slowQueries;
  readonly fullScanQueries: typeof fullScanQueries;
  readonly partHealth: typeof partHealth;
  readonly columnCompression: typeof columnCompression;
  readonly stuckMutations: typeof stuckMutations;
  readonly activeMerges: typeof activeMerges;
  readonly refreshableViewHealth: typeof refreshableViewHealth;
  readonly replicaHealth: typeof replicaHealth;
  readonly diskCacheHealth: typeof diskCacheHealth;
  readonly dictionaryHealth: typeof dictionaryHealth;
  readonly liveQueries: typeof liveQueries;
  readonly queryErrors: typeof queryErrors;
  readonly sealedQueryStats: typeof sealedQueryStats;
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
export const queryLogSummary: {
  <
    F extends FrameLike,
    const By extends "hash" | "chdf" | "user" | string | readonly string[] = "hash",
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const Hash extends string = "normalized_query_hash",
    const User extends string | undefined = undefined,
  >(
    frame: F,
    opts?: QueryLogSummaryOptions<By, Quantiles, Hash, User>,
  ): SameFrame<F, QueryLogSummarySchema<SchemaOfFrame<F>, By, Quantiles, Hash, User, SingleEntityKeyOfFrame<F>>>;
  <
    S extends Schema = DynamicSchema,
    const By extends "hash" | "chdf" | "user" | string | readonly string[] = "hash",
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const Hash extends string = "normalized_query_hash",
    const User extends string | undefined = undefined,
  >(
    opts?: QueryLogSummaryOptions<By, Quantiles, Hash, User>,
  ): FrameFn<S, QueryLogSummarySchema<S, By, Quantiles, Hash, User>>;
} = /* @__PURE__ */ dualFrame(
  "ops.queryLogSummary",
  "window chdfOnly by sortBy limit includeErrors initialOnly initialQuery eventDate quantiles approx type time on hash durationMs readRows readBytes memoryUsage user logComment exceptionCode",
  <
    S extends Schema = DynamicSchema,
    const By extends "hash" | "chdf" | "user" | string | readonly string[] = "hash",
    const Quantiles extends readonly number[] = readonly [0.5, 0.95, 0.99],
    const Hash extends string = "normalized_query_hash",
    const User extends string | undefined = undefined,
  >(
    opts: QueryLogSummaryOptions<By, Quantiles, Hash, User> = {},
  ): FrameFn<S, QueryLogSummarySchema<S, By, Quantiles, Hash, User>> => {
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
    const { quantiles, approx } = resolveApproxQuantiles(opts.quantiles, opts.approx, [0.5, 0.95, 0.99], "ops.queryLogSummary", "_ms");
    if (sortMetric === "p95_ms" && !quantiles.some((qc) => qc.label === "p95_ms")) {
      fail("E-TYPE", 'ops.queryLogSummary({ sortBy: "p95_ms" }) requires 0.95 in quantiles.');
    }
    const limit = requirePositiveInt(opts.limit, "ops.queryLogSummary", "limit");

    const explicitTime = resolveTimeAlias(opts.on, opts.time, "ops.queryLogSummary", "time");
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
      customGroupCols = dedupeCols(list);
    } else {
      fail("E-TYPE", `ops.queryLogSummary({ by }) must be "hash", "chdf", "user", a column name, or array of column names.`);
    }

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.queryLogSummary");
      const timeCol = resolveTimeCol(frame, explicitTime, "event_time");
      const userCol = resolveSingleEntityCol(frame, opts.user, "user");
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

      let cur: Frame<DynamicSchema> = (frame as Frame<S>).untyped().filter((r) => {
        const preds: Expr<TBool, boolean>[] = [queryTypePred(r[typeCol]!, includeErrors)];
        if (initialCol !== undefined) preds.push(r[initialCol]!.cast(t.Int64).eq(1));
        if (windowDur !== undefined) {
          if (dateCol !== undefined) preds.push(eventDatePrunePred(r[dateCol]!, windowDur, timeRt));
          preds.push(r[timeCol]!.ge(ago(windowDur) as never));
        }
        if (chdfOnly) preds.push(chdfCommentPred(r[logCommentCol]!));
        return preds.reduce((acc, p) => acc.and(p));
      });

      if (extractChdfHash) {
        cur = cur.assign((r) => {
          const cmt = r[logCommentCol]!.cast(t.String);
          const extracted = cmt.str.extract("^chdf:([^\\s]+)");
          return {
            chdf_plan_hash: when([[extracted.notNull().and(extracted.ne("")), extracted]], lit(null, t.String)),
          };
        });
      }

      const grouped = cur.groupBy(groupCols).agg((r) => {
        const d = r[durCol]!.cast(t.Float64);
        const rr = r[readRowsCol]!.cast(t.Float64);
        const rb = r[readBytesCol]!.cast(t.Float64);
        const mem = r[memCol]!.cast(t.Float64);
        const typeNotFinish = r[typeCol]!.cast(t.String).ne("QueryFinish");
        const isErr = excCol ? typeNotFinish.or(r[excCol]!.cast(t.Int64).ne(0)) : typeNotFinish;
        const qObj: Record<string, C.AggValue> = {};
        for (const qc of quantiles) {
          qObj[qc.label] = approx ? d.quantile(qc.q, { approx: true }) : d.quantile(qc.q);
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
      });

      let out = withOptionalRoles(
        grouped.assign((r) => {
          const execs = r["executions"]!.cast(t.Float64);
          const totRows = r["total_read_rows"]!.cast(t.Float64);
          const errs = r["error_count"]!.cast(t.Float64);
          return {
            avg_read_rows: when([[execs.gt(0), totRows.div(execs)]], lit(0, t.Float64)),
            error_rate: when([[execs.gt(0), errs.div(execs)]], lit(0, t.Float64)),
          };
        }),
        {
          measures: Object.freeze([
            Object.freeze(["executions", additiveRole()] as const),
            Object.freeze(["total_duration_ms", additiveRole()] as const),
            ...quantiles.map((qc) =>
              Object.freeze([qc.label, nonAdditiveRole("Duration quantile cannot be summed or averaged.")] as const),
            ),
            Object.freeze(["total_read_rows", additiveRole()] as const),
            Object.freeze(["total_read_bytes", additiveRole()] as const),
            Object.freeze(["peak_memory_bytes", nonAdditiveRole("Peak memory is a maximum and cannot be summed.")] as const),
            Object.freeze(["avg_read_rows", ratioRole("total_read_rows", "executions")] as const),
            Object.freeze(["error_count", additiveRole()] as const),
            Object.freeze(["error_rate", ratioRole("error_count", "executions")] as const),
          ]),
        },
      );

      out = sortBySpecs(out, [desc(sortMetric), ...groupCols.map((c) => asc(c))]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<S, QueryLogSummarySchema<S, By, Quantiles, Hash, User>>;
  },
);

// ---------------------------------------------------------------------------
// 2. Slow & Heavy Query Diagnostics (`slowQueries`)
// ---------------------------------------------------------------------------

/**
 * Filter `system.query_log` for queries exceeding `thresholdMs` (default `1000`), `minReadRows`, or
 * `minMemoryBytes`, returning a clean diagnostic projection sorted slowest-first.
 */
export const slowQueries: {
  <
    F extends FrameLike,
    const Time extends string | undefined = undefined,
    const QueryId extends string = "query_id",
    const User extends string | undefined = undefined,
    const DurationMs extends string = "query_duration_ms",
    const ReadRows extends string = "read_rows",
    const ReadBytes extends string = "read_bytes",
    const MemoryUsage extends string = "memory_usage",
    const LogComment extends string = "log_comment",
    const Query extends string = "query",
  >(
    frame: F,
    opts?: SlowQueriesOptions<Time, QueryId, User, DurationMs, ReadRows, ReadBytes, MemoryUsage, LogComment, Query>,
  ): SameFrame<F, SlowQueriesSchema<SchemaOfFrame<F>, Time, QueryId, User, DurationMs, ReadRows, ReadBytes, MemoryUsage, LogComment, Query>>;
  <
    S extends Schema = DynamicSchema,
    const Time extends string | undefined = undefined,
    const QueryId extends string = "query_id",
    const User extends string | undefined = undefined,
    const DurationMs extends string = "query_duration_ms",
    const ReadRows extends string = "read_rows",
    const ReadBytes extends string = "read_bytes",
    const MemoryUsage extends string = "memory_usage",
    const LogComment extends string = "log_comment",
    const Query extends string = "query",
  >(
    opts?: SlowQueriesOptions<Time, QueryId, User, DurationMs, ReadRows, ReadBytes, MemoryUsage, LogComment, Query>,
  ): FrameFn<S, SlowQueriesSchema<S, Time, QueryId, User, DurationMs, ReadRows, ReadBytes, MemoryUsage, LogComment, Query>>;
} = /* @__PURE__ */ dualFrame(
  "ops.slowQueries",
  "thresholdMs minReadRows minMemoryBytes window chdfOnly includeErrors initialOnly initialQuery eventDate limit type time on queryId user durationMs readRows readBytes memoryUsage logComment query",
  <
    S extends Schema = DynamicSchema,
    const Time extends string | undefined = undefined,
    const QueryId extends string = "query_id",
    const User extends string | undefined = undefined,
    const DurationMs extends string = "query_duration_ms",
    const ReadRows extends string = "read_rows",
    const ReadBytes extends string = "read_bytes",
    const MemoryUsage extends string = "memory_usage",
    const LogComment extends string = "log_comment",
    const Query extends string = "query",
  >(
    opts: SlowQueriesOptions<Time, QueryId, User, DurationMs, ReadRows, ReadBytes, MemoryUsage, LogComment, Query> = {},
  ): FrameFn<S, SlowQueriesSchema<S, Time, QueryId, User, DurationMs, ReadRows, ReadBytes, MemoryUsage, LogComment, Query>> => {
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

    const explicitTime = resolveTimeAlias(opts.on, opts.time, "ops.slowQueries", "time");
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
      requireFrame(frame, "ops.slowQueries");
      const timeCol = resolveTimeCol(frame, explicitTime, "event_time");
      const userCol = resolveSingleEntityCol(frame, opts.user, "user");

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

      let out: Frame<DynamicSchema> = (frame as Frame<S>)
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
        }));

      out = withOptionalRoles(out, {
        eventTime: "event_time",
        measures: Object.freeze([
          Object.freeze(["query_duration_ms", nonAdditiveRole("Per-query latency cannot be summed across unrelated queries.", "ms")] as const),
          Object.freeze(["read_rows", additiveRole()] as const),
          Object.freeze(["read_bytes", additiveRole({ unit: "bytes" })] as const),
          Object.freeze(["memory_usage", nonAdditiveRole("Peak per-query memory cannot be summed across overlapping queries.", "bytes")] as const),
        ]),
      });
      out = sortBySpecs(out, [desc("query_duration_ms"), desc("event_time"), asc("query_id")]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<S, SlowQueriesSchema<S, Time, QueryId, User, DurationMs, ReadRows, ReadBytes, MemoryUsage, LogComment, Query>>;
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
export const fullScanQueries: {
  <
    F extends FrameLike,
    const Time extends string | undefined = undefined,
    const QueryId extends string = "query_id",
    const User extends string | undefined = undefined,
    const DurationMs extends string = "query_duration_ms",
    const ReadRows extends string = "read_rows",
    const ResultRows extends string = "result_rows",
    const ReadBytes extends string = "read_bytes",
    const LogComment extends string = "log_comment",
    const Query extends string = "query",
  >(
    frame: F,
    opts?: FullScanQueriesOptions<Time, QueryId, User, DurationMs, ReadRows, ResultRows, ReadBytes, LogComment, Query>,
  ): SameFrame<F, FullScanQueriesSchema<SchemaOfFrame<F>, Time, QueryId, User, DurationMs, ReadRows, ResultRows, ReadBytes, LogComment, Query>>;
  <
    S extends Schema = DynamicSchema,
    const Time extends string | undefined = undefined,
    const QueryId extends string = "query_id",
    const User extends string | undefined = undefined,
    const DurationMs extends string = "query_duration_ms",
    const ReadRows extends string = "read_rows",
    const ResultRows extends string = "result_rows",
    const ReadBytes extends string = "read_bytes",
    const LogComment extends string = "log_comment",
    const Query extends string = "query",
  >(
    opts?: FullScanQueriesOptions<Time, QueryId, User, DurationMs, ReadRows, ResultRows, ReadBytes, LogComment, Query>,
  ): FrameFn<S, FullScanQueriesSchema<S, Time, QueryId, User, DurationMs, ReadRows, ResultRows, ReadBytes, LogComment, Query>>;
} = /* @__PURE__ */ dualFrame(
  "ops.fullScanQueries",
  "minReadRows maxSelectivity window chdfOnly includeErrors initialOnly initialQuery eventDate limit type time on queryId user durationMs readRows readBytes resultRows logComment query",
  <
    S extends Schema = DynamicSchema,
    const Time extends string | undefined = undefined,
    const QueryId extends string = "query_id",
    const User extends string | undefined = undefined,
    const DurationMs extends string = "query_duration_ms",
    const ReadRows extends string = "read_rows",
    const ResultRows extends string = "result_rows",
    const ReadBytes extends string = "read_bytes",
    const LogComment extends string = "log_comment",
    const Query extends string = "query",
  >(
    opts: FullScanQueriesOptions<Time, QueryId, User, DurationMs, ReadRows, ResultRows, ReadBytes, LogComment, Query> = {},
  ): FrameFn<S, FullScanQueriesSchema<S, Time, QueryId, User, DurationMs, ReadRows, ResultRows, ReadBytes, LogComment, Query>> => {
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

    const explicitTime = resolveTimeAlias(opts.on, opts.time, "ops.fullScanQueries", "time");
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
      requireFrame(frame, "ops.fullScanQueries");
      const timeCol = resolveTimeCol(frame, explicitTime, "event_time");
      const userCol = resolveSingleEntityCol(frame, opts.user, "user");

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

      let out: Frame<DynamicSchema> = (frame as Frame<S>)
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
        .filter((r) => r["selectivity"]!.cast(t.Float64).le(maxSelectivity));

      out = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze(["selectivity", nonAdditiveRole("Query selectivity ratio cannot be summed or averaged.")] as const),
          Object.freeze(["scan_ratio", nonAdditiveRole("Query scan amplification ratio cannot be summed or averaged.")] as const),
        ]),
      });

      out = sortBySpecs(out, [desc("read_rows"), desc("query_duration_ms"), asc("query_id")]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<S, FullScanQueriesSchema<S, Time, QueryId, User, DurationMs, ReadRows, ResultRows, ReadBytes, LogComment, Query>>;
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
export const partHealth: {
  <
    F extends FrameLike,
    const Db extends string = "database",
    const Tbl extends string = "table",
  >(
    frame: F,
    opts?: PartHealthOptions<Db, Tbl>,
  ): SameFrame<F, PartHealthSchema<SchemaOfFrame<F>, Db, Tbl>>;
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Tbl extends string = "table",
  >(
    opts?: PartHealthOptions<Db, Tbl>,
  ): FrameFn<S, PartHealthSchema<S, Db, Tbl>>;
} = /* @__PURE__ */ dualFrame(
  "ops.partHealth",
  "database warnParts onlyWarnings limit databaseCol tableCol activeCol rowsCol bytesOnDiskCol uncompressedBytesCol partTypeCol",
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Tbl extends string = "table",
  >(
    opts: PartHealthOptions<Db, Tbl> = {},
  ): FrameFn<S, PartHealthSchema<S, Db, Tbl>> => {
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
      requireFrame(frame, "ops.partHealth");
      requireCol(frame, dbCol, { caller: "ops.partHealth", label: "databaseCol" });
      requireCol(frame, tblCol, { caller: "ops.partHealth", label: "tableCol" });
      requireCol(frame, activeCol, { caller: "ops.partHealth", label: "activeCol" });
      requireCol(frame, rowsCol, { numeric: true, caller: "ops.partHealth", label: "rowsCol" });
      requireCol(frame, diskCol, { numeric: true, caller: "ops.partHealth", label: "bytesOnDiskCol" });
      requireCol(frame, uncompCol, { numeric: true, caller: "ops.partHealth", label: "uncompressedBytesCol" });
      requireCol(frame, partTypeCol, { caller: "ops.partHealth", label: "partTypeCol" });

      let cur: Frame<DynamicSchema> = (frame as Frame<S>)
        .untyped()
        .filter((r) => {
          const activePred = r[activeCol]!.cast(t.Int64).eq(1);
          return database !== undefined ? activePred.and(r[dbCol]!.cast(t.String).eq(database)) : activePred;
        })
        .groupBy([dbCol, tblCol])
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
        });

      if (onlyWarnings) {
        cur = cur.filter((r) => r["part_explosion_warning"]!);
      }

      let out = withOptionalRoles(cur, {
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
      });

      out = sortBySpecs(out, [desc("active_parts"), desc("bytes_on_disk"), asc(dbCol), asc(tblCol)]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<S, PartHealthSchema<S, Db, Tbl>>;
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
export const columnCompression: {
  <
    F extends FrameLike,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const Name extends string | undefined = undefined,
    const Type extends string = "type",
  >(
    frame: F,
    opts?: ColumnCompressionOptions<Db, Tbl, Name, Type>,
  ): SameFrame<F, ColumnCompressionSchema<SchemaOfFrame<F>, Db, Tbl, Name, Type>>;
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const Name extends string | undefined = undefined,
    const Type extends string = "type",
  >(
    opts?: ColumnCompressionOptions<Db, Tbl, Name, Type>,
  ): FrameFn<S, ColumnCompressionSchema<S, Db, Tbl, Name, Type>>;
} = /* @__PURE__ */ dualFrame(
  "ops.columnCompression",
  "database table minBytes limit databaseCol tableCol nameCol typeCol compressedBytesCol uncompressedBytesCol",
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const Name extends string | undefined = undefined,
    const Type extends string = "type",
  >(
    opts: ColumnCompressionOptions<Db, Tbl, Name, Type> = {},
  ): FrameFn<S, ColumnCompressionSchema<S, Db, Tbl, Name, Type>> => {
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
      requireFrame(frame, "ops.columnCompression");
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

      let cur: Frame<DynamicSchema> = (frame as Frame<S>).untyped();
      if (isPartsColumns || database !== undefined || table !== undefined) {
        cur = cur.filter((r) => {
          const preds: Expr<TBool, boolean>[] = [];
          if (isPartsColumns) preds.push(r["active"]!.cast(t.Int64).eq(1));
          if (database !== undefined) preds.push(r[dbCol]!.cast(t.String).eq(database));
          if (table !== undefined) preds.push(r[tblCol]!.cast(t.String).eq(table));
          return preds.reduce((acc, p) => acc.and(p));
        });
      }

      const tableBytesTmp = "__ops_table_bytes";
      let out: Frame<DynamicSchema> = cur
        .groupBy([dbCol, tblCol, nameCol, typeCol])
        .agg((r) => ({
          data_compressed_bytes: r[compCol]!.sum(),
          data_uncompressed_bytes: r[uncompCol]!.sum(),
        }))
        .assign((r) => ({
          [tableBytesTmp]: r["data_compressed_bytes"]!.cast(t.Float64).sum().over({ by: [dbCol, tblCol] }),
        }))
        .assign((r) => {
          const comp = r["data_compressed_bytes"]!.cast(t.Float64);
          const uncomp = r["data_uncompressed_bytes"]!.cast(t.Float64);
          const tblBytes = r[tableBytesTmp]!.cast(t.Float64);
          return {
            compression_ratio: when([[comp.gt(0), uncomp.div(comp)]], lit(0, t.Float64)),
            pct_of_table_bytes: when([[tblBytes.gt(0), comp.div(tblBytes)]], lit(0, t.Float64)),
          };
        })
        .drop(tableBytesTmp);

      if (minBytes > 0) {
        out = out.filter((r) => r["data_compressed_bytes"]!.cast(t.Float64).ge(minBytes));
      }

      out = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze(["data_compressed_bytes", additiveRole()] as const),
          Object.freeze(["data_uncompressed_bytes", additiveRole()] as const),
          Object.freeze(["compression_ratio", nonAdditiveRole("Column compression ratio cannot be summed or averaged.")] as const),
          Object.freeze(["pct_of_table_bytes", nonAdditiveRole("Table storage share cannot be summed across tables.")] as const),
        ]),
      });

      out = sortBySpecs(out, [desc("data_compressed_bytes"), asc(dbCol), asc(tblCol), asc(nameCol)]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<S, ColumnCompressionSchema<S, Db, Tbl, Name, Type>>;
  },
);

// ---------------------------------------------------------------------------
// 6. Stuck / Active Mutations (`stuckMutations`)
// ---------------------------------------------------------------------------

/**
 * Filter `system.mutations` (`is_done = 0`) for active, failing, or long-running mutations, computing
 * `age_seconds` via `now().dt.diff(create_time, "s")`, sorted by `parts_to_do` descending.
 */
export const stuckMutations: {
  <
    F extends FrameLike,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const MutId extends string = "mutation_id",
    const CreateTime extends string | undefined = undefined,
    const PartsToDo extends string = "parts_to_do",
    const FailReason extends string = "latest_fail_reason",
    const Cmd extends string = "command",
  >(
    frame: F,
    opts?: StuckMutationsOptions<Db, Tbl, MutId, CreateTime, PartsToDo, FailReason, Cmd>,
  ): SameFrame<F, StuckMutationsSchema<SchemaOfFrame<F>, Db, Tbl, MutId, CreateTime, PartsToDo, FailReason, Cmd>>;
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const MutId extends string = "mutation_id",
    const CreateTime extends string | undefined = undefined,
    const PartsToDo extends string = "parts_to_do",
    const FailReason extends string = "latest_fail_reason",
    const Cmd extends string = "command",
  >(
    opts?: StuckMutationsOptions<Db, Tbl, MutId, CreateTime, PartsToDo, FailReason, Cmd>,
  ): FrameFn<S, StuckMutationsSchema<S, Db, Tbl, MutId, CreateTime, PartsToDo, FailReason, Cmd>>;
} = /* @__PURE__ */ dualFrame(
  "ops.stuckMutations",
  "database onlyFailed minAgeSeconds limit databaseCol tableCol mutationIdCol commandCol createTimeCol on partsToDoCol isDoneCol latestFailReasonCol",
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const MutId extends string = "mutation_id",
    const CreateTime extends string | undefined = undefined,
    const PartsToDo extends string = "parts_to_do",
    const FailReason extends string = "latest_fail_reason",
    const Cmd extends string = "command",
  >(
    opts: StuckMutationsOptions<Db, Tbl, MutId, CreateTime, PartsToDo, FailReason, Cmd> = {},
  ): FrameFn<S, StuckMutationsSchema<S, Db, Tbl, MutId, CreateTime, PartsToDo, FailReason, Cmd>> => {
    const database = requireOptionalString(opts.database, "ops.stuckMutations", "database");
    const onlyFailed = requireBool(opts.onlyFailed, false, "ops.stuckMutations", "onlyFailed");
    const minAgeSeconds =
      opts.minAgeSeconds !== undefined ? requireNonNegNumber(opts.minAgeSeconds, "ops.stuckMutations", "minAgeSeconds") : undefined;
    const limit = requirePositiveInt(opts.limit, "ops.stuckMutations", "limit");

    const explicitCreateTime = resolveTimeAlias(opts.on, opts.createTimeCol, "ops.stuckMutations", "createTimeCol");
    const dbCol = ident(opts.databaseCol ?? "database");
    const tblCol = ident(opts.tableCol ?? "table");
    const mutIdCol = ident(opts.mutationIdCol ?? "mutation_id");
    const cmdCol = ident(opts.commandCol ?? "command");
    const partsCol = ident(opts.partsToDoCol ?? "parts_to_do");
    const doneCol = ident(opts.isDoneCol ?? "is_done");
    const failCol = ident(opts.latestFailReasonCol ?? "latest_fail_reason");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.stuckMutations");
      const createCol = resolveTimeCol(frame, explicitCreateTime, "create_time");
      requireCol(frame, dbCol, { caller: "ops.stuckMutations", label: "databaseCol" });
      requireCol(frame, tblCol, { caller: "ops.stuckMutations", label: "tableCol" });
      requireCol(frame, mutIdCol, { caller: "ops.stuckMutations", label: "mutationIdCol" });
      requireCol(frame, cmdCol, { caller: "ops.stuckMutations", label: "commandCol" });
      requireTemporalCol(frame, createCol, "ops.stuckMutations", "createTimeCol");
      requireCol(frame, partsCol, { numeric: true, caller: "ops.stuckMutations", label: "partsToDoCol" });
      requireCol(frame, doneCol, { caller: "ops.stuckMutations", label: "isDoneCol" });
      requireCol(frame, failCol, { caller: "ops.stuckMutations", label: "latestFailReasonCol" });

      let out: Frame<DynamicSchema> = (frame as Frame<S>)
        .untyped()
        .filter((r) => {
          const preds: Expr<TBool, boolean>[] = [r[doneCol]!.cast(t.Int64).eq(0)];
          if (database !== undefined) preds.push(r[dbCol]!.cast(t.String).eq(database));
          if (onlyFailed) preds.push(r[failCol]!.cast(t.String).ne(""));
          return preds.reduce((acc, p) => acc.and(p));
        })
        .select((r) => ({
          database: r[dbCol]!,
          table: r[tblCol]!,
          mutation_id: r[mutIdCol]!,
          create_time: r[createCol]!,
          parts_to_do: r[partsCol]!,
          age_seconds: now().dt.diff(r[createCol]! as never, "s"),
          latest_fail_reason: r[failCol]!,
          command: r[cmdCol]!,
        }));

      if (minAgeSeconds !== undefined) {
        out = out.filter((r) => r["age_seconds"]!.cast(t.Float64).ge(minAgeSeconds));
      }

      out = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze(["age_seconds", nonAdditiveRole("Mutation elapsed age cannot be summed across mutations.")] as const),
        ]),
      });

      out = sortBySpecs(out, [desc("parts_to_do"), desc("age_seconds"), asc("database"), asc("table"), asc("mutation_id")]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<S, StuckMutationsSchema<S, Db, Tbl, MutId, CreateTime, PartsToDo, FailReason, Cmd>>;
  },
);

// ---------------------------------------------------------------------------
// 7. Active Background Merges (`activeMerges`)
// ---------------------------------------------------------------------------

/**
 * Inspect `system.merges` (`database`, `table`, `elapsed`, `progress`, `num_parts`,
 * `total_size_bytes_compressed`, `memory_usage`, `is_mutation`), sorted by `elapsed` descending.
 */
export const activeMerges: {
  <
    F extends FrameLike,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const Elapsed extends string = "elapsed",
    const Progress extends string = "progress",
    const NumParts extends string = "num_parts",
    const CompBytes extends string = "total_size_bytes_compressed",
    const Mem extends string = "memory_usage",
    const IsMut extends string = "is_mutation",
  >(
    frame: F,
    opts?: ActiveMergesOptions<Db, Tbl, Elapsed, Progress, NumParts, CompBytes, Mem, IsMut>,
  ): SameFrame<F, ActiveMergesSchema<SchemaOfFrame<F>, Db, Tbl, Elapsed, Progress, NumParts, CompBytes, Mem, IsMut>>;
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const Elapsed extends string = "elapsed",
    const Progress extends string = "progress",
    const NumParts extends string = "num_parts",
    const CompBytes extends string = "total_size_bytes_compressed",
    const Mem extends string = "memory_usage",
    const IsMut extends string = "is_mutation",
  >(
    opts?: ActiveMergesOptions<Db, Tbl, Elapsed, Progress, NumParts, CompBytes, Mem, IsMut>,
  ): FrameFn<S, ActiveMergesSchema<S, Db, Tbl, Elapsed, Progress, NumParts, CompBytes, Mem, IsMut>>;
} = /* @__PURE__ */ dualFrame(
  "ops.activeMerges",
  "database table onlyMutations minElapsed limit databaseCol tableCol elapsedCol progressCol numPartsCol totalSizeBytesCol memoryUsageCol isMutationCol",
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const Elapsed extends string = "elapsed",
    const Progress extends string = "progress",
    const NumParts extends string = "num_parts",
    const CompBytes extends string = "total_size_bytes_compressed",
    const Mem extends string = "memory_usage",
    const IsMut extends string = "is_mutation",
  >(
    opts: ActiveMergesOptions<Db, Tbl, Elapsed, Progress, NumParts, CompBytes, Mem, IsMut> = {},
  ): FrameFn<S, ActiveMergesSchema<S, Db, Tbl, Elapsed, Progress, NumParts, CompBytes, Mem, IsMut>> => {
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
      requireFrame(frame, "ops.activeMerges");
      requireCol(frame, dbCol, { caller: "ops.activeMerges", label: "databaseCol" });
      requireCol(frame, tblCol, { caller: "ops.activeMerges", label: "tableCol" });
      requireCol(frame, elapsedCol, { numeric: true, caller: "ops.activeMerges", label: "elapsedCol" });
      requireCol(frame, progressCol, { numeric: true, caller: "ops.activeMerges", label: "progressCol" });
      requireCol(frame, numPartsCol, { numeric: true, caller: "ops.activeMerges", label: "numPartsCol" });
      requireCol(frame, sizeCol, { numeric: true, caller: "ops.activeMerges", label: "totalSizeBytesCol" });
      requireCol(frame, memCol, { numeric: true, caller: "ops.activeMerges", label: "memoryUsageCol" });
      requireCol(frame, isMutCol, { caller: "ops.activeMerges", label: "isMutationCol" });

      let cur: Frame<DynamicSchema> = (frame as Frame<S>).untyped();
      if (database !== undefined || table !== undefined || onlyMutations || minElapsed !== undefined) {
        cur = cur.filter((r) => {
          const preds: Expr<TBool, boolean>[] = [];
          if (database !== undefined) preds.push(r[dbCol]!.cast(t.String).eq(database));
          if (table !== undefined) preds.push(r[tblCol]!.cast(t.String).eq(table));
          if (onlyMutations) preds.push(r[isMutCol]!.cast(t.Int64).eq(1));
          if (minElapsed !== undefined) preds.push(r[elapsedCol]!.cast(t.Float64).ge(minElapsed));
          return preds.reduce((acc, p) => acc.and(p));
        });
      }

      let out: Frame<DynamicSchema> = cur.select((r) => ({
        database: r[dbCol]!,
        table: r[tblCol]!,
        elapsed: r[elapsedCol]!,
        progress: r[progressCol]!,
        num_parts: r[numPartsCol]!,
        total_size_bytes_compressed: r[sizeCol]!,
        memory_usage: r[memCol]!,
        is_mutation: r[isMutCol]!,
      }));

      out = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze(["elapsed", nonAdditiveRole("Merge elapsed wall-clock seconds cannot be summed.")] as const),
          Object.freeze(["progress", nonAdditiveRole("Merge completion fraction cannot be summed or averaged.")] as const),
        ]),
      });

      out = sortBySpecs(out, [desc("elapsed"), desc("total_size_bytes_compressed"), asc("database"), asc("table")]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<S, ActiveMergesSchema<S, Db, Tbl, Elapsed, Progress, NumParts, CompBytes, Mem, IsMut>>;
  },
);

// ---------------------------------------------------------------------------
// 8. Refreshable Materialized View Health (`refreshableViewHealth`)
// ---------------------------------------------------------------------------

/**
 * Inspect `system.view_refreshes` (`status`, `last_refresh_result`, `exception`, overdue `next_refresh_time`,
 * `last_success_age_s`, `last_success_duration_ms`, `retry`, `progress`, `is_overdue`, `is_unhealthy`),
 * complementing catalog RMV metadata (`#514`). Tags derived timing/progress fields `nonAdditive`.
 */
export const refreshableViewHealth: {
  <
    F extends FrameLike,
    const Db extends string = "database",
    const View extends string = "view",
    const Status extends string = "status",
    const LastSuccessTime extends string = "last_success_time",
    const NextRefreshTime extends string = "next_refresh_time",
    const Exc extends string = "exception",
    const Progress extends string = "progress",
  >(
    frame: F,
    opts?: RefreshableViewHealthOptions<Db, View, Status, LastSuccessTime, NextRefreshTime, Exc, Progress>,
  ): SameFrame<F, RefreshableViewHealthSchema<SchemaOfFrame<F>, Db, View, Status, LastSuccessTime, NextRefreshTime, Exc, Progress>>;
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const View extends string = "view",
    const Status extends string = "status",
    const LastSuccessTime extends string = "last_success_time",
    const NextRefreshTime extends string = "next_refresh_time",
    const Exc extends string = "exception",
    const Progress extends string = "progress",
  >(
    opts?: RefreshableViewHealthOptions<Db, View, Status, LastSuccessTime, NextRefreshTime, Exc, Progress>,
  ): FrameFn<S, RefreshableViewHealthSchema<S, Db, View, Status, LastSuccessTime, NextRefreshTime, Exc, Progress>>;
} = /* @__PURE__ */ dualFrame(
  "ops.refreshableViewHealth",
  "database view onlyUnhealthy onlyFailed overdueGraceSeconds maxAgeSeconds limit databaseCol viewCol statusCol lastRefreshResultCol lastSuccessTimeCol lastSuccessDurationMsCol nextRefreshTimeCol exceptionCol retryCol progressCol",
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const View extends string = "view",
    const Status extends string = "status",
    const LastSuccessTime extends string = "last_success_time",
    const NextRefreshTime extends string = "next_refresh_time",
    const Exc extends string = "exception",
    const Progress extends string = "progress",
  >(
    opts: RefreshableViewHealthOptions<Db, View, Status, LastSuccessTime, NextRefreshTime, Exc, Progress> = {},
  ): FrameFn<S, RefreshableViewHealthSchema<S, Db, View, Status, LastSuccessTime, NextRefreshTime, Exc, Progress>> => {
      const database = requireOptionalString(opts.database, "ops.refreshableViewHealth", "database");
      const view = requireOptionalString(opts.view, "ops.refreshableViewHealth", "view");
      const onlyUnhealthy = requireBool(opts.onlyUnhealthy, false, "ops.refreshableViewHealth", "onlyUnhealthy");
      const onlyFailed = requireBool(opts.onlyFailed, false, "ops.refreshableViewHealth", "onlyFailed");
      const overdueGraceSeconds =
        opts.overdueGraceSeconds !== undefined
          ? requireNonNegNumber(opts.overdueGraceSeconds, "ops.refreshableViewHealth", "overdueGraceSeconds")
          : 0;
      const maxAgeSeconds =
        opts.maxAgeSeconds !== undefined
          ? requireNonNegNumber(opts.maxAgeSeconds, "ops.refreshableViewHealth", "maxAgeSeconds")
          : undefined;
      const limit = requirePositiveInt(opts.limit, "ops.refreshableViewHealth", "limit");

      const dbCol = ident(opts.databaseCol ?? "database");
      const viewCol = ident(opts.viewCol ?? "view");
      const statusCol = ident(opts.statusCol ?? "status");
      const explicitLastResultCol =
        opts.lastRefreshResultCol !== undefined ? ident(opts.lastRefreshResultCol) : undefined;
      const lastSuccessCol = ident(opts.lastSuccessTimeCol ?? "last_success_time");
      const explicitLastDurCol =
        opts.lastSuccessDurationMsCol !== undefined ? ident(opts.lastSuccessDurationMsCol) : undefined;
      const nextRefreshCol = ident(opts.nextRefreshTimeCol ?? "next_refresh_time");
      const excCol = ident(opts.exceptionCol ?? "exception");
      const explicitRetryCol = opts.retryCol !== undefined ? ident(opts.retryCol) : undefined;
      const progressCol = ident(opts.progressCol ?? "progress");

      return ((frame: Frame<S>) => {
        requireFrame(frame, "ops.refreshableViewHealth");
        requireCol(frame, dbCol, { caller: "ops.refreshableViewHealth", label: "databaseCol" });
        requireCol(frame, viewCol, { caller: "ops.refreshableViewHealth", label: "viewCol" });
        requireCol(frame, statusCol, { caller: "ops.refreshableViewHealth", label: "statusCol" });
        requireTemporalCol(frame, lastSuccessCol, "ops.refreshableViewHealth", "lastSuccessTimeCol");
        requireTemporalCol(frame, nextRefreshCol, "ops.refreshableViewHealth", "nextRefreshTimeCol");
        requireCol(frame, excCol, { caller: "ops.refreshableViewHealth", label: "exceptionCol" });
        requireCol(frame, progressCol, { numeric: true, caller: "ops.refreshableViewHealth", label: "progressCol" });
        const lastResultCol = optionalCol(frame, explicitLastResultCol, "last_refresh_result", {
          caller: "ops.refreshableViewHealth",
          label: "lastRefreshResultCol",
        });
        const lastDurCol = optionalCol(frame, explicitLastDurCol, "last_success_duration_ms", {
          numeric: true,
          caller: "ops.refreshableViewHealth",
          label: "lastSuccessDurationMsCol",
        });
        const retryCol = optionalCol(frame, explicitRetryCol, "retry", {
          numeric: true,
          caller: "ops.refreshableViewHealth",
          label: "retryCol",
        });

        let cur: Frame<DynamicSchema> = (frame as Frame<S>).untyped();
        if (database !== undefined || view !== undefined) {
          cur = cur.filter((r) => {
            const preds: Expr<TBool, boolean>[] = [];
            if (database !== undefined) preds.push(r[dbCol]!.cast(t.String).eq(database));
            if (view !== undefined) preds.push(r[viewCol]!.cast(t.String).eq(view));
            return preds.reduce((acc, p) => acc.and(p));
          });
        }

        const sRawOverdue = "__ops_rmv_raw_overdue";
        let out: Frame<DynamicSchema> = cur
          .select((r) => {
            const exc = r[excCol]!.cast(t.String).fillNull("");
            const lastSuc = r[lastSuccessCol]!;
            const nextRef = r[nextRefreshCol]!;
            const lastRes =
              lastResultCol !== undefined
                ? r[lastResultCol]!.cast(t.String).fillNull("")
                : when(
                    [
                      [exc.ne(""), lit("Error", t.String)],
                      [lastSuc.notNull(), lit("Finished", t.String)],
                    ],
                    lit("Unknown", t.String),
                  );
            return {
              database: r[dbCol]!,
              view: r[viewCol]!,
              status: r[statusCol]!,
              last_refresh_result: lastRes,
              last_success_time: lastSuc,
              last_success_age_s: when(
                [[lastSuc.notNull(), now().dt.diff(lastSuc as never, "s").cast(t.Float64)]],
                lit(null, t.Float64),
              ),
              last_success_duration_ms:
                lastDurCol !== undefined ? r[lastDurCol]!.cast(t.Float64) : lit(null, t.Float64),
              next_refresh_time: nextRef,
              [sRawOverdue]: when(
                [[nextRef.notNull(), now().dt.diff(nextRef as never, "s").cast(t.Float64)]],
                lit(null, t.Float64),
              ),
              exception: r[excCol]!,
              retry: retryCol !== undefined ? r[retryCol]!.cast(t.Int64).fillNull(0) : lit(0, t.Int64),
              progress: r[progressCol]!,
            };
          })
          .assign((r) => {
            const st = r["status"]!.cast(t.String).fillNull("");
            const rawOv = r[sRawOverdue]!.cast(t.Float64);
            const isOverdue = st
              .ne("Disabled")
              .and(rawOv.notNull())
              .and(rawOv.gt(overdueGraceSeconds))
              .fillNull(false);
            const overdueSecs = when(
              [
                [isOverdue, rawOv],
                [r["next_refresh_time"]!.notNull(), lit(0, t.Float64)],
              ],
              lit(null, t.Float64),
            );
            const exc = r["exception"]!.cast(t.String).fillNull("");
            const lastRes = r["last_refresh_result"]!.cast(t.String).fillNull("");
            const isUnhealthy = exc
              .ne("")
              .or(lastRes.eq("Error"))
              .or(isOverdue)
              .or(st.eq("MissingDependencies"))
              .fillNull(false);
            return {
              overdue_seconds: overdueSecs,
              is_overdue: isOverdue,
              is_unhealthy: isUnhealthy,
            };
          })
          .drop(sRawOverdue);

        if (onlyFailed || onlyUnhealthy || maxAgeSeconds !== undefined) {
          out = out.filter((r) => {
            const preds: Expr<TBool, boolean>[] = [];
            if (onlyFailed) {
              preds.push(
                r["exception"]!.cast(t.String).fillNull("").ne("").or(r["last_refresh_result"]!.cast(t.String).eq("Error")),
              );
            }
            if (onlyUnhealthy) preds.push(r["is_unhealthy"]!.eq(true));
            if (maxAgeSeconds !== undefined) {
              const age = r["last_success_age_s"]!.cast(t.Float64);
              preds.push(age.isNull().or(age.ge(maxAgeSeconds)));
            }
            return preds.reduce((acc, p) => acc.and(p));
          });
        }

        out = withOptionalRoles(out, {
          measures: Object.freeze([
            Object.freeze(["last_success_age_s", nonAdditiveRole("Elapsed seconds since last successful refresh cannot be summed across views.", "s")] as const),
            Object.freeze(["last_success_duration_ms", nonAdditiveRole("Last refresh duration cannot be summed across views.", "ms")] as const),
            Object.freeze(["overdue_seconds", nonAdditiveRole("Refresh overdue duration cannot be summed across views.", "s")] as const),
            Object.freeze(["progress", nonAdditiveRole("Refresh completion fraction cannot be summed or averaged.")] as const),
            Object.freeze(["retry", nonAdditiveRole("Current refresh retry count cannot be summed across views.")] as const),
          ]),
        });

        out = sortBySpecs(out, [desc("is_unhealthy"), desc("is_overdue"), desc("last_success_age_s"), asc("database"), asc("view")]);
        if (limit !== undefined) out = out.limit(limit);
        return out;
      }) as unknown as FrameFn<
        S,
        RefreshableViewHealthSchema<S, Db, View, Status, LastSuccessTime, NextRefreshTime, Exc, Progress>
      >;
    },
  );

// ---------------------------------------------------------------------------
// 8. Replica, Disk/Cache & Dictionary Health Monitors (ADR 0240)
// ---------------------------------------------------------------------------

/**
 * Inspect ClickHouse `system.replicas` for readonly replicas, expired ZooKeeper/Keeper sessions,
 * degraded active replica ratios, replication delay lag, and elevated queue sizes.
 */
export const replicaHealth: {
  <
    F extends FrameLike,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const FutureParts extends string | undefined = undefined,
    const PartsToCheck extends string | undefined = undefined,
    const InsertsInQueue extends string | undefined = undefined,
    const MergesInQueue extends string | undefined = undefined,
    const ZkExc extends string | undefined = undefined,
  >(
    frame: F,
    opts?: ReplicaHealthOptions<Db, Tbl, FutureParts, PartsToCheck, InsertsInQueue, MergesInQueue, ZkExc>,
  ): SameFrame<F, ReplicaHealthSchema<SchemaOfFrame<F>, Db, Tbl, FutureParts, PartsToCheck, InsertsInQueue, MergesInQueue, ZkExc>>;
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const FutureParts extends string | undefined = undefined,
    const PartsToCheck extends string | undefined = undefined,
    const InsertsInQueue extends string | undefined = undefined,
    const MergesInQueue extends string | undefined = undefined,
    const ZkExc extends string | undefined = undefined,
  >(
    opts?: ReplicaHealthOptions<Db, Tbl, FutureParts, PartsToCheck, InsertsInQueue, MergesInQueue, ZkExc>,
  ): FrameFn<S, ReplicaHealthSchema<S, Db, Tbl, FutureParts, PartsToCheck, InsertsInQueue, MergesInQueue, ZkExc>>;
} = /* @__PURE__ */ dualFrame(
  "ops.replicaHealth",
  "maxDelaySeconds maxQueueSize onlyUnhealthy limit databaseCol tableCol isReadonlyCol isSessionExpiredCol futurePartsCol partsToCheckCol queueSizeCol insertsInQueueCol mergesInQueueCol absoluteDelayCol totalReplicasCol activeReplicasCol zookeeperExceptionCol",
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Tbl extends string = "table",
    const FutureParts extends string | undefined = undefined,
    const PartsToCheck extends string | undefined = undefined,
    const InsertsInQueue extends string | undefined = undefined,
    const MergesInQueue extends string | undefined = undefined,
    const ZkExc extends string | undefined = undefined,
  >(
    opts: ReplicaHealthOptions<Db, Tbl, FutureParts, PartsToCheck, InsertsInQueue, MergesInQueue, ZkExc> = {},
  ): FrameFn<S, ReplicaHealthSchema<S, Db, Tbl, FutureParts, PartsToCheck, InsertsInQueue, MergesInQueue, ZkExc>> => {
    const maxDelaySeconds = opts.maxDelaySeconds !== undefined
      ? requireNonNegNumber(opts.maxDelaySeconds, "ops.replicaHealth", "maxDelaySeconds")
      : 300;
    const maxQueueSize = opts.maxQueueSize !== undefined
      ? requireNonNegNumber(opts.maxQueueSize, "ops.replicaHealth", "maxQueueSize")
      : 100;
    const onlyUnhealthy = requireBool(opts.onlyUnhealthy, false, "ops.replicaHealth", "onlyUnhealthy");
    const limit = requirePositiveInt(opts.limit, "ops.replicaHealth", "limit");

    const dbCol = ident(opts.databaseCol ?? "database");
    const tableCol = ident(opts.tableCol ?? "table");
    const roCol = ident(opts.isReadonlyCol ?? "is_readonly");
    const expCol = ident(opts.isSessionExpiredCol ?? "is_session_expired");
    const qCol = ident(opts.queueSizeCol ?? "queue_size");
    const delayCol = ident(opts.absoluteDelayCol ?? "absolute_delay");
    const totalCol = ident(opts.totalReplicasCol ?? "total_replicas");
    const activeCol = ident(opts.activeReplicasCol ?? "active_replicas");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.replicaHealth");
      for (const c of [dbCol, tableCol, roCol, expCol]) {
        requireCol(frame, c, { caller: "ops.replicaHealth", label: c });
      }
      for (const c of [qCol, delayCol, totalCol, activeCol]) {
        requireCol(frame, c, { numeric: true, caller: "ops.replicaHealth", label: c });
      }
      const futCol = optionalCol(frame, opts.futurePartsCol, "future_parts", { caller: "ops.replicaHealth", label: "futurePartsCol", numeric: true });
      const checkCol = optionalCol(frame, opts.partsToCheckCol, "parts_to_check", { caller: "ops.replicaHealth", label: "partsToCheckCol", numeric: true });
      const insQCol = optionalCol(frame, opts.insertsInQueueCol, "inserts_in_queue", { caller: "ops.replicaHealth", label: "insertsInQueueCol", numeric: true });
      const mrgQCol = optionalCol(frame, opts.mergesInQueueCol, "merges_in_queue", { caller: "ops.replicaHealth", label: "mergesInQueueCol", numeric: true });
      const zkExcCol = optionalCol(frame, opts.zookeeperExceptionCol, "zookeeper_exception", { caller: "ops.replicaHealth", label: "zookeeperExceptionCol" });

      let out = (frame as Frame<S>).untyped()
        .select((r) => {
          const ro = r[roCol]!.cast(t.Float64).gt(0).fillNull(false);
          const exp = r[expCol]!.cast(t.Float64).gt(0).fillNull(false);
          const q = r[qCol]!.cast(t.Float64);
          const delay = r[delayCol]!.cast(t.Float64);
          const tot = r[totalCol]!.cast(t.Float64);
          const act = r[activeCol]!.cast(t.Float64);
          const isDegraded = tot.le(0).or(act.lt(tot)).fillNull(false);
          const isLagging = delay.gt(maxDelaySeconds).fillNull(false);
          const isQueueHigh = q.gt(maxQueueSize).fillNull(false);
          const hasZkExc = zkExcCol !== undefined
            ? r[zkExcCol]!.cast(t.String).fillNull("").ne("").fillNull(false)
            : (lit(false, t.Bool) as Expr<TBool, boolean>);
          const rec: Record<string, C.RowValue> = {
            database: r[dbCol]!,
            table: r[tableCol]!,
            is_readonly_flag: ro,
            is_expired_flag: exp,
            total_replicas: tot,
            active_replicas: act,
            replica_ratio: when([[tot.gt(0), act.div(tot)]], lit(0, t.Float64)),
            queue_size: q,
            absolute_delay: delay,
            is_degraded: isDegraded,
            is_lagging: isLagging,
            is_queue_high: isQueueHigh,
            is_unhealthy: ro.or(exp).or(isDegraded).or(isLagging).or(isQueueHigh).or(hasZkExc).fillNull(false),
          };
          if (futCol !== undefined) rec["future_parts"] = r[futCol]!.cast(t.Float64);
          if (checkCol !== undefined) rec["parts_to_check"] = r[checkCol]!.cast(t.Float64);
          if (insQCol !== undefined) rec["inserts_in_queue"] = r[insQCol]!.cast(t.Float64);
          if (mrgQCol !== undefined) rec["merges_in_queue"] = r[mrgQCol]!.cast(t.Float64);
          if (zkExcCol !== undefined) rec["zookeeper_exception"] = r[zkExcCol]!;
          return rec;
        });

      if (onlyUnhealthy) out = out.filter((r) => r["is_unhealthy"]!);
      out = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze(["replica_ratio", nonAdditiveRole("Replica availability ratio cannot be summed or re-averaged.")] as const),
          Object.freeze(["absolute_delay", nonAdditiveRole("Replication delay seconds cannot be summed across tables.", "s")] as const),
          Object.freeze(["queue_size", additiveRole()] as const),
          Object.freeze(["total_replicas", nonAdditiveRole("Replica topology counts are non-additive across tables.")] as const),
          Object.freeze(["active_replicas", nonAdditiveRole("Active replica counts are non-additive across tables.")] as const),
          ...(futCol !== undefined ? [Object.freeze(["future_parts", additiveRole()] as const)] : []),
          ...(checkCol !== undefined ? [Object.freeze(["parts_to_check", additiveRole()] as const)] : []),
          ...(insQCol !== undefined ? [Object.freeze(["inserts_in_queue", additiveRole()] as const)] : []),
          ...(mrgQCol !== undefined ? [Object.freeze(["merges_in_queue", additiveRole()] as const)] : []),
        ]),
      });
      out = sortBySpecs(out, [desc("is_unhealthy"), desc("absolute_delay"), desc("queue_size"), asc("database"), asc("table")]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<
      S,
      ReplicaHealthSchema<S, Db, Tbl, FutureParts, PartsToCheck, InsertsInQueue, MergesInQueue, ZkExc>
    >;
  },
);

/**
 * Inspect ClickHouse `system.disks` (and optional filesystem cache hit/miss counters)
 * computing free/used/unreserved space ratios, low-space alerts, and optional `cache_hit_ratio`.
 */
export const diskCacheHealth: {
  <
    F extends FrameLike,
    const Name extends string = "name",
    const Type extends string | undefined = undefined,
    const Unreserved extends string | undefined = undefined,
    const KeepFree extends string | undefined = undefined,
    const CacheHits extends string | undefined = undefined,
    const CacheMisses extends string | undefined = undefined,
  >(
    frame: F,
    opts?: DiskCacheHealthOptions<Name, Type, Unreserved, KeepFree, CacheHits, CacheMisses>,
  ): SameFrame<F, DiskCacheHealthSchema<SchemaOfFrame<F>, Name, Type, Unreserved, KeepFree, CacheHits, CacheMisses>>;
  <
    S extends Schema = DynamicSchema,
    const Name extends string = "name",
    const Type extends string | undefined = undefined,
    const Unreserved extends string | undefined = undefined,
    const KeepFree extends string | undefined = undefined,
    const CacheHits extends string | undefined = undefined,
    const CacheMisses extends string | undefined = undefined,
  >(
    opts?: DiskCacheHealthOptions<Name, Type, Unreserved, KeepFree, CacheHits, CacheMisses>,
  ): FrameFn<S, DiskCacheHealthSchema<S, Name, Type, Unreserved, KeepFree, CacheHits, CacheMisses>>;
} = /* @__PURE__ */ dualFrame(
  "ops.diskCacheHealth",
  "minFreeRatio onlyUnhealthy limit nameCol freeSpaceCol totalSpaceCol unreservedSpaceCol keepFreeSpaceCol typeCol cacheHitsCol cacheMissesCol",
  <
    S extends Schema = DynamicSchema,
    const Name extends string = "name",
    const Type extends string | undefined = undefined,
    const Unreserved extends string | undefined = undefined,
    const KeepFree extends string | undefined = undefined,
    const CacheHits extends string | undefined = undefined,
    const CacheMisses extends string | undefined = undefined,
  >(
    opts: DiskCacheHealthOptions<Name, Type, Unreserved, KeepFree, CacheHits, CacheMisses> = {},
  ): FrameFn<S, DiskCacheHealthSchema<S, Name, Type, Unreserved, KeepFree, CacheHits, CacheMisses>> => {
    const minFreeRatio = opts.minFreeRatio ?? 0.15;
    if (typeof minFreeRatio !== "number" || !Number.isFinite(minFreeRatio) || minFreeRatio < 0 || minFreeRatio > 1) {
      fail("E-TYPE", `ops.diskCacheHealth({ minFreeRatio }) must be in [0, 1], got ${String(minFreeRatio)}.`);
    }
    const onlyUnhealthy = requireBool(opts.onlyUnhealthy, false, "ops.diskCacheHealth", "onlyUnhealthy");
    const limit = requirePositiveInt(opts.limit, "ops.diskCacheHealth", "limit");

    const nameCol = ident(opts.nameCol ?? "name");
    const freeCol = ident(opts.freeSpaceCol ?? "free_space");
    const totalCol = ident(opts.totalSpaceCol ?? "total_space");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.diskCacheHealth");
      requireCol(frame, nameCol, { caller: "ops.diskCacheHealth", label: nameCol });
      requireCol(frame, freeCol, { numeric: true, caller: "ops.diskCacheHealth", label: freeCol });
      requireCol(frame, totalCol, { numeric: true, caller: "ops.diskCacheHealth", label: totalCol });
      const unresCol = optionalCol(frame, opts.unreservedSpaceCol, "unreserved_space", { caller: "ops.diskCacheHealth", label: "unreservedSpaceCol", numeric: true });
      const keepCol = optionalCol(frame, opts.keepFreeSpaceCol, "keep_free_space", { caller: "ops.diskCacheHealth", label: "keepFreeSpaceCol", numeric: true });
      const typeCol = optionalCol(frame, opts.typeCol, "type", { caller: "ops.diskCacheHealth", label: "typeCol" });
      const hitsCol = optionalCol(frame, opts.cacheHitsCol, "cache_hits", { caller: "ops.diskCacheHealth", label: "cacheHitsCol", numeric: true });
      const missesCol = optionalCol(frame, opts.cacheMissesCol, "cache_misses", { caller: "ops.diskCacheHealth", label: "cacheMissesCol", numeric: true });
      const hasCache = hitsCol !== undefined && missesCol !== undefined;
      const nullF64 = lit(null, t.Nullable(t.Float64));

      let out = (frame as Frame<S>).untyped()
        .select((r) => {
          const free = r[freeCol]!.cast(t.Float64);
          const tot = r[totalCol]!.cast(t.Float64);
          const used = tot.sub(free);
          const freeRatio = when([[tot.gt(0), free.div(tot)]], nullF64);
          const usedRatio = when([[tot.gt(0), used.div(tot)]], nullF64);
          const isLowSpace = when([[tot.gt(0), free.div(tot).lt(minFreeRatio)]], lit(false, t.Bool)).fillNull(false);
          const rec: Record<string, C.RowValue> = {
            name: r[nameCol]!,
            free_space: free,
            total_space: tot,
            used_space: used,
            free_ratio: freeRatio,
            used_ratio: usedRatio,
            is_low_space: isLowSpace,
          };
          if (typeCol !== undefined) rec["type"] = r[typeCol]!;
          if (unresCol !== undefined) {
            const unres = r[unresCol]!.cast(t.Float64);
            rec["unreserved_space"] = unres;
            rec["unreserved_ratio"] = when([[tot.gt(0), unres.div(tot)]], nullF64);
          }
          if (keepCol !== undefined) rec["keep_free_space"] = r[keepCol]!.cast(t.Float64);
          if (hasCache) {
            const hits = r[hitsCol!]!.cast(t.Float64);
            const misses = r[missesCol!]!.cast(t.Float64);
            const all = hits.add(misses);
            rec["cache_hits"] = hits;
            rec["cache_misses"] = misses;
            rec["cache_hit_ratio"] = when([[all.gt(0), hits.div(all)]], nullF64);
          }
          return rec;
        });

      if (onlyUnhealthy) out = out.filter((r) => r["is_low_space"]!);
      out = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze(["free_space", additiveRole({ unit: "bytes" })] as const),
          Object.freeze(["total_space", additiveRole({ unit: "bytes" })] as const),
          Object.freeze(["used_space", additiveRole({ unit: "bytes" })] as const),
          Object.freeze(["free_ratio", nonAdditiveRole("Disk free ratio cannot be summed or re-averaged.")] as const),
          Object.freeze(["used_ratio", nonAdditiveRole("Disk used ratio cannot be summed or re-averaged.")] as const),
          ...(unresCol !== undefined
            ? [
                Object.freeze(["unreserved_space", additiveRole({ unit: "bytes" })] as const),
                Object.freeze(["unreserved_ratio", nonAdditiveRole("Unreserved disk space ratio cannot be summed or re-averaged.")] as const),
              ]
            : []),
          ...(keepCol !== undefined ? [Object.freeze(["keep_free_space", additiveRole({ unit: "bytes" })] as const)] : []),
          ...(hasCache
            ? [
                Object.freeze(["cache_hits", additiveRole()] as const),
                Object.freeze(["cache_misses", additiveRole()] as const),
                Object.freeze(["cache_hit_ratio", nonAdditiveRole("Filesystem cache hit ratio cannot be summed or re-averaged.")] as const),
              ]
            : []),
        ]),
      });
      out = sortBySpecs(out, [desc("is_low_space"), asc("free_ratio"), asc("name")]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<
      S,
      DiskCacheHealthSchema<S, Name, Type, Unreserved, KeepFree, CacheHits, CacheMisses>
    >;
  },
);

/**
 * Inspect ClickHouse `system.dictionaries` for load status, exceptions, allocated MiB,
 * average bytes per element, and optional staleness.
 */
export const dictionaryHealth: {
  <
    F extends FrameLike,
    const Db extends string = "database",
    const Name extends string = "name",
    const LoadFactor extends string | undefined = undefined,
    const LoadingDuration extends string | undefined = undefined,
    const LastUpdate extends string | undefined = undefined,
  >(
    frame: F,
    opts?: DictionaryHealthOptions<Db, Name, LoadFactor, LoadingDuration, LastUpdate>,
  ): SameFrame<F, DictionaryHealthSchema<SchemaOfFrame<F>, Db, Name, LoadFactor, LoadingDuration, LastUpdate>>;
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Name extends string = "name",
    const LoadFactor extends string | undefined = undefined,
    const LoadingDuration extends string | undefined = undefined,
    const LastUpdate extends string | undefined = undefined,
  >(
    opts?: DictionaryHealthOptions<Db, Name, LoadFactor, LoadingDuration, LastUpdate>,
  ): FrameFn<S, DictionaryHealthSchema<S, Db, Name, LoadFactor, LoadingDuration, LastUpdate>>;
} = /* @__PURE__ */ dualFrame(
  "ops.dictionaryHealth",
  "staleAfterSeconds onlyUnhealthy limit databaseCol nameCol statusCol bytesAllocatedCol elementCountCol loadFactorCol loadingDurationCol lastUpdateCol lastExceptionCol",
  <
    S extends Schema = DynamicSchema,
    const Db extends string = "database",
    const Name extends string = "name",
    const LoadFactor extends string | undefined = undefined,
    const LoadingDuration extends string | undefined = undefined,
    const LastUpdate extends string | undefined = undefined,
  >(
    opts: DictionaryHealthOptions<Db, Name, LoadFactor, LoadingDuration, LastUpdate> = {},
  ): FrameFn<S, DictionaryHealthSchema<S, Db, Name, LoadFactor, LoadingDuration, LastUpdate>> => {
    const staleAfterSeconds = opts.staleAfterSeconds !== undefined
      ? requireNonNegNumber(opts.staleAfterSeconds, "ops.dictionaryHealth", "staleAfterSeconds")
      : undefined;
    const onlyUnhealthy = requireBool(opts.onlyUnhealthy, false, "ops.dictionaryHealth", "onlyUnhealthy");
    const limit = requirePositiveInt(opts.limit, "ops.dictionaryHealth", "limit");

    const dbCol = ident(opts.databaseCol ?? "database");
    const nameCol = ident(opts.nameCol ?? "name");
    const statusCol = ident(opts.statusCol ?? "status");
    const bytesCol = ident(opts.bytesAllocatedCol ?? "bytes_allocated");
    const elemCol = ident(opts.elementCountCol ?? "element_count");
    const excCol = ident(opts.lastExceptionCol ?? "last_exception");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.dictionaryHealth");
      for (const c of [dbCol, nameCol, statusCol, excCol]) {
        requireCol(frame, c, { caller: "ops.dictionaryHealth", label: c });
      }
      requireCol(frame, bytesCol, { numeric: true, caller: "ops.dictionaryHealth", label: bytesCol });
      requireCol(frame, elemCol, { numeric: true, caller: "ops.dictionaryHealth", label: elemCol });
      const lfCol = optionalCol(frame, opts.loadFactorCol, "load_factor", { caller: "ops.dictionaryHealth", label: "loadFactorCol", numeric: true });
      const ldCol = optionalCol(frame, opts.loadingDurationCol, "loading_duration", { caller: "ops.dictionaryHealth", label: "loadingDurationCol", numeric: true });
      const updCol = optionalCol(frame, opts.lastUpdateCol, "last_successful_update_time", { caller: "ops.dictionaryHealth", label: "lastUpdateCol" });
      if (updCol !== undefined) {
        requireTemporalCol(frame, updCol, "ops.dictionaryHealth", "lastUpdateCol");
      }

      let out = (frame as Frame<S>).untyped()
        .select((r) => {
          const status = r[statusCol]!.cast(t.String);
          const bytes = r[bytesCol]!.cast(t.Float64);
          const elems = r[elemCol]!.cast(t.Float64);
          const exc = r[excCol]!.cast(t.String);
          const isLoaded = status.str.upper().isIn(["LOADED", "LOADED_AND_RELOADING"]).fillNull(false);
          const hasExc = exc.fillNull("").ne("").fillNull(false);
          let isStale = lit(false, t.Bool) as Expr<TBool, boolean>;
          const rec: Record<string, C.RowValue> = {
            database: r[dbCol]!,
            name: r[nameCol]!,
            status,
            is_loaded: isLoaded,
            has_exception: hasExc,
            bytes_allocated: bytes,
            allocated_mib: bytes.div(1_048_576),
            element_count: elems,
            avg_bytes_per_element: when([[elems.gt(0), bytes.div(elems)]], lit(null, t.Nullable(t.Float64))),
            last_exception: exc,
          };
          if (lfCol !== undefined) rec["load_factor"] = r[lfCol]!.cast(t.Float64);
          if (ldCol !== undefined) rec["loading_duration"] = r[ldCol]!.cast(t.Float64);
          if (updCol !== undefined) {
            const upd = r[updCol]!;
            const hasLoadedTime = upd.notNull().and(
              (upd as unknown as { dt: { toUnixTimestamp(): Expr<TInt, boolean> } }).dt.toUnixTimestamp().gt(0),
            );
            const ageS = when(
              [[hasLoadedTime, now().dt.diff(upd as never, "s").cast(t.Float64)]],
              lit(null, t.Nullable(t.Float64)),
            );
            rec["last_successful_update_time"] = upd;
            rec["last_update_age_s"] = ageS;
            if (staleAfterSeconds !== undefined) {
              isStale = hasLoadedTime.and(ageS.gt(staleAfterSeconds)).fillNull(false);
            }
          }
          rec["is_stale"] = isStale;
          rec["is_unhealthy"] = isLoaded.not().or(hasExc).or(isStale).fillNull(false);
          return rec;
        });

      if (onlyUnhealthy) out = out.filter((r) => r["is_unhealthy"]!);
      out = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze(["bytes_allocated", additiveRole({ unit: "bytes" })] as const),
          Object.freeze(["allocated_mib", additiveRole({ unit: "MiB" })] as const),
          Object.freeze(["element_count", additiveRole()] as const),
          Object.freeze(["avg_bytes_per_element", nonAdditiveRole("Average bytes per dictionary element cannot be re-averaged.")] as const),
          ...(lfCol !== undefined ? [Object.freeze(["load_factor", nonAdditiveRole("Dictionary hash load factor cannot be summed or re-averaged.")] as const)] : []),
          ...(ldCol !== undefined ? [Object.freeze(["loading_duration", nonAdditiveRole("Dictionary loading duration cannot be summed across dictionaries.", "s")] as const)] : []),
          ...(updCol !== undefined ? [Object.freeze(["last_update_age_s", nonAdditiveRole("Dictionary age cannot be summed across dictionaries.", "s")] as const)] : []),
        ]),
      });
      out = sortBySpecs(out, [desc("is_unhealthy"), desc("has_exception"), desc("bytes_allocated"), asc("database"), asc("name")]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<
      S,
      DictionaryHealthSchema<S, Db, Name, LoadFactor, LoadingDuration, LastUpdate>
    >;
  },
);

// ---------------------------------------------------------------------------
// 9. Live Queries (`system.processes`) & Server Errors (`system.errors`)
// ---------------------------------------------------------------------------

/**
 * Inspect currently executing ClickHouse queries from `system.processes` (using only common
 * ClickHouse 26.8/26.12 columns) for slow, high-memory, or cancelled queries.
 */
export const liveQueries: {
  <
    F extends FrameLike,
    const QueryId extends string = "query_id",
    const User extends string = "user",
    const Query extends string = "query",
    const CurrentDb extends string | undefined = undefined,
    const ClientName extends string | undefined = undefined,
    const Hash extends string | undefined = undefined,
  >(
    frame: F,
    opts?: LiveQueriesOptions<QueryId, User, Query, CurrentDb, ClientName, Hash>,
  ): SameFrame<F, LiveQueriesSchema<SchemaOfFrame<F>, QueryId, User, Query, CurrentDb, ClientName, Hash>>;
  <
    S extends Schema = DynamicSchema,
    const QueryId extends string = "query_id",
    const User extends string = "user",
    const Query extends string = "query",
    const CurrentDb extends string | undefined = undefined,
    const ClientName extends string | undefined = undefined,
    const Hash extends string | undefined = undefined,
  >(
    opts?: LiveQueriesOptions<QueryId, User, Query, CurrentDb, ClientName, Hash>,
  ): FrameFn<S, LiveQueriesSchema<S, QueryId, User, Query, CurrentDb, ClientName, Hash>>;
} = /* @__PURE__ */ dualFrame(
  "ops.liveQueries",
  "minElapsedSeconds excludeInternal warnElapsedSeconds warnMemoryBytes onlyWarnings limit queryIdCol userCol queryCol elapsedCol readRowsCol readBytesCol memoryUsageCol peakMemoryUsageCol isCancelledCol isInternalCol currentDatabaseCol clientNameCol normalizedQueryHashCol",
  <
    S extends Schema = DynamicSchema,
    const QueryId extends string = "query_id",
    const User extends string = "user",
    const Query extends string = "query",
    const CurrentDb extends string | undefined = undefined,
    const ClientName extends string | undefined = undefined,
    const Hash extends string | undefined = undefined,
  >(
    opts: LiveQueriesOptions<QueryId, User, Query, CurrentDb, ClientName, Hash> = {},
  ): FrameFn<S, LiveQueriesSchema<S, QueryId, User, Query, CurrentDb, ClientName, Hash>> => {
    const minElapsedSeconds = opts.minElapsedSeconds !== undefined
      ? requireNonNegNumber(opts.minElapsedSeconds, "ops.liveQueries", "minElapsedSeconds")
      : undefined;
    const excludeInternal = requireBool(opts.excludeInternal, true, "ops.liveQueries", "excludeInternal");
    const warnElapsedSeconds = opts.warnElapsedSeconds !== undefined
      ? requireNonNegNumber(opts.warnElapsedSeconds, "ops.liveQueries", "warnElapsedSeconds")
      : 10;
    const warnMemoryBytes = opts.warnMemoryBytes !== undefined
      ? requireNonNegNumber(opts.warnMemoryBytes, "ops.liveQueries", "warnMemoryBytes")
      : 1_073_741_824;
    const onlyWarnings = requireBool(opts.onlyWarnings, false, "ops.liveQueries", "onlyWarnings");
    const limit = requirePositiveInt(opts.limit, "ops.liveQueries", "limit");

    const qidCol = ident(opts.queryIdCol ?? "query_id");
    const userCol = ident(opts.userCol ?? "user");
    const queryCol = ident(opts.queryCol ?? "query");
    const elapsedCol = ident(opts.elapsedCol ?? "elapsed");
    const rrCol = ident(opts.readRowsCol ?? "read_rows");
    const rbCol = ident(opts.readBytesCol ?? "read_bytes");
    const memCol = ident(opts.memoryUsageCol ?? "memory_usage");
    const peakMemCol = ident(opts.peakMemoryUsageCol ?? "peak_memory_usage");
    const cancelCol = ident(opts.isCancelledCol ?? "is_cancelled");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.liveQueries");
      for (const c of [qidCol, userCol, queryCol, cancelCol]) {
        requireCol(frame, c, { caller: "ops.liveQueries", label: c });
      }
      for (const c of [elapsedCol, rrCol, rbCol, memCol, peakMemCol]) {
        requireCol(frame, c, { numeric: true, caller: "ops.liveQueries", label: c });
      }
      const internalCol = optionalCol(frame, opts.isInternalCol, "is_internal", { caller: "ops.liveQueries", label: "isInternalCol" });
      const dbCol = optionalCol(frame, opts.currentDatabaseCol, "current_database", { caller: "ops.liveQueries", label: "currentDatabaseCol" });
      const clientCol = optionalCol(frame, opts.clientNameCol, "client_name", { caller: "ops.liveQueries", label: "clientNameCol" });
      const hashCol = optionalCol(frame, opts.normalizedQueryHashCol, "normalized_query_hash", { caller: "ops.liveQueries", label: "normalizedQueryHashCol" });

      let cur = (frame as Frame<S>).untyped();
      if (excludeInternal && internalCol !== undefined) {
        cur = cur.filter((r) => r[internalCol]!.cast(t.Float64).eq(0).fillNull(true));
      }
      if (minElapsedSeconds !== undefined) {
        cur = cur.filter((r) => r[elapsedCol]!.cast(t.Float64).ge(minElapsedSeconds));
      }

      let out = cur.select((r) => {
        const elapsed = r[elapsedCol]!.cast(t.Float64);
        const mem = r[memCol]!.cast(t.Float64);
        const isCancelled = r[cancelCol]!.cast(t.Float64).gt(0).fillNull(false);
        const isSlow = elapsed.ge(warnElapsedSeconds).fillNull(false);
        const isHighMem = mem.ge(warnMemoryBytes).fillNull(false);
        const rec: Record<string, C.RowValue> = {
          query_id: r[qidCol]!,
          user: r[userCol]!,
          query: r[queryCol]!,
          elapsed,
          read_rows: r[rrCol]!.cast(t.Float64),
          read_bytes: r[rbCol]!.cast(t.Float64),
          memory_usage: mem,
          peak_memory_usage: r[peakMemCol]!.cast(t.Float64),
          is_cancelled_flag: isCancelled,
          is_slow: isSlow,
          is_high_memory: isHighMem,
          is_warning: isSlow.or(isHighMem).or(isCancelled).fillNull(false),
        };
        if (dbCol !== undefined) rec["current_database"] = r[dbCol]!.cast(t.String);
        if (clientCol !== undefined) rec["client_name"] = r[clientCol]!.cast(t.String);
        if (hashCol !== undefined) rec["normalized_query_hash"] = r[hashCol]!.cast(t.String);
        return rec;
      });

      if (onlyWarnings) out = out.filter((r) => r["is_warning"]!);
      out = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze(["elapsed", nonAdditiveRole("Per-query elapsed seconds cannot be summed across concurrent queries.", "s")] as const),
          Object.freeze(["read_rows", additiveRole()] as const),
          Object.freeze(["read_bytes", additiveRole({ unit: "bytes" })] as const),
          Object.freeze(["memory_usage", additiveRole({ unit: "bytes" })] as const),
          Object.freeze(["peak_memory_usage", nonAdditiveRole("Per-query peak memory usage cannot be summed across queries.", "bytes")] as const),
        ]),
      });
      out = sortBySpecs(out, [desc("is_warning"), desc("elapsed"), desc("memory_usage"), asc("query_id")]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<
      S,
      LiveQueriesSchema<S, QueryId, User, Query, CurrentDb, ClientName, Hash>
    >;
  },
);

/**
 * Inspect ClickHouse server error counters from `system.errors` (using only common ClickHouse
 * 26.8/26.12 columns) with optional lookback window, minimum count, and recency flags.
 */
export const queryErrors: {
  <
    F extends FrameLike,
    const Name extends string = "name",
    const LastErrorTime extends string = "last_error_time",
    const LastErrorMessage extends string = "last_error_message",
  >(
    frame: F,
    opts?: QueryErrorsOptions<Name, LastErrorTime, LastErrorMessage>,
  ): SameFrame<F, QueryErrorsSchema<SchemaOfFrame<F>, Name, LastErrorTime, LastErrorMessage>>;
  <
    S extends Schema = DynamicSchema,
    const Name extends string = "name",
    const LastErrorTime extends string = "last_error_time",
    const LastErrorMessage extends string = "last_error_message",
  >(
    opts?: QueryErrorsOptions<Name, LastErrorTime, LastErrorMessage>,
  ): FrameFn<S, QueryErrorsSchema<S, Name, LastErrorTime, LastErrorMessage>>;
} = /* @__PURE__ */ dualFrame(
  "ops.queryErrors",
  "window minCount includeRemote limit nameCol codeCol valueCol lastErrorTimeCol lastErrorMessageCol remoteCol",
  <
    S extends Schema = DynamicSchema,
    const Name extends string = "name",
    const LastErrorTime extends string = "last_error_time",
    const LastErrorMessage extends string = "last_error_message",
  >(
    opts: QueryErrorsOptions<Name, LastErrorTime, LastErrorMessage> = {},
  ): FrameFn<S, QueryErrorsSchema<S, Name, LastErrorTime, LastErrorMessage>> => {
    const windowInput = requirePositiveWindow(opts.window, "ops.queryErrors");
    const recentSeconds = windowInput !== undefined ? Number(BigInt(fixedDuration(windowInput).ns)) / 1e9 : 3600;
    const minCount = opts.minCount !== undefined
      ? requireNonNegNumber(opts.minCount, "ops.queryErrors", "minCount")
      : 1;
    const includeRemote = requireBool(opts.includeRemote, true, "ops.queryErrors", "includeRemote");
    const limit = requirePositiveInt(opts.limit, "ops.queryErrors", "limit");

    const nameCol = ident(opts.nameCol ?? "name");
    const codeCol = ident(opts.codeCol ?? "code");
    const valueCol = ident(opts.valueCol ?? "value");
    const timeCol = ident(opts.lastErrorTimeCol ?? "last_error_time");
    const msgCol = ident(opts.lastErrorMessageCol ?? "last_error_message");
    const remoteCol = ident(opts.remoteCol ?? "remote");

    return ((frame: Frame<S>) => {
      requireFrame(frame, "ops.queryErrors");
      for (const c of [nameCol, msgCol, remoteCol]) {
        requireCol(frame, c, { caller: "ops.queryErrors", label: c });
      }
      requireCol(frame, codeCol, { numeric: true, caller: "ops.queryErrors", label: codeCol });
      requireCol(frame, valueCol, { numeric: true, caller: "ops.queryErrors", label: valueCol });
      requireTemporalCol(frame, timeCol, "ops.queryErrors", "lastErrorTimeCol");

      let cur = (frame as Frame<S>).untyped();
      cur = cur.filter((r) => r[valueCol]!.cast(t.Float64).ge(minCount));
      if (!includeRemote) {
        cur = cur.filter((r) => r[remoteCol]!.cast(t.Float64).eq(0).fillNull(true));
      }
      if (windowInput !== undefined) {
        cur = cur.filter((r) => r[timeCol]!.ge(ago(windowInput) as never));
      }

      let out = cur.select((r) => {
        const lastT = r[timeCol]!;
        const hasTime = lastT.notNull().and(
          (lastT as unknown as { dt: { toUnixTimestamp(): Expr<TInt, boolean> } }).dt.toUnixTimestamp().gt(0),
        );
        const ageS = when(
          [[hasTime, now().dt.diff(lastT as never, "s").cast(t.Float64)]],
          lit(null, t.Nullable(t.Float64)),
        );
        const isRecent = hasTime.and(ageS.ge(0)).and(ageS.le(recentSeconds)).fillNull(false);
        return {
          name: r[nameCol]!,
          code: r[codeCol]!.cast(t.Int64),
          count: r[valueCol]!.cast(t.Float64),
          last_error_time: lastT,
          last_error_message: r[msgCol]!,
          is_remote: r[remoteCol]!.cast(t.Float64).gt(0).fillNull(false),
          age_seconds: ageS,
          is_recent: isRecent,
        };
      });

      out = withOptionalRoles(out, {
        measures: Object.freeze([
          Object.freeze(["count", additiveRole()] as const),
          Object.freeze(["age_seconds", nonAdditiveRole("Error age seconds cannot be summed across error codes.", "s")] as const),
        ]),
      });
      out = sortBySpecs(out, [desc("count"), asc("age_seconds"), asc("name")]);
      if (limit !== undefined) out = out.limit(limit);
      return out;
    }) as unknown as FrameFn<S, QueryErrorsSchema<S, Name, LastErrorTime, LastErrorMessage>>;
  },
);

const SEALED_QUERY_TYPES_SQL = "'QueryFinish', 'ExceptionBeforeStart', 'ExceptionWhileProcessing'";

function quoteOpsTable(raw: string): string {
  const trimmed = raw.trim();
  const dot = trimmed.indexOf(".");
  if (dot < 0) return `\`${ident(trimmed).replace(/`/g, "``")}\``;
  if (dot === 0 || dot === trimmed.length - 1 || trimmed.indexOf(".", dot + 1) >= 0) {
    fail("E-NAME", `ops.sealedQueryStats({ table }) ${JSON.stringify(raw)} must be "table" or "database.table".`);
  }
  const db = ident(trimmed.slice(0, dot));
  const tbl = ident(trimmed.slice(dot + 1));
  return `\`${db.replace(/`/g, "``")}\`.\`${tbl.replace(/`/g, "``")}\``;
}

function tableColumnArray(table: C.Table, name: string): readonly unknown[] {
  const col = table.col(name);
  const out: unknown[] = new Array(table.numRows);
  for (let i = 0; i < table.numRows; i++) out[i] = col.get(i);
  return out;
}

function concatBytes(chunks: readonly Uint8Array[], totalLen: number): Uint8Array {
  const out = new Uint8Array(totalLen);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function decodeRowBinaryScalars(buf: Uint8Array): Record<string, unknown>[] {
  if (buf.byteLength === 0) return [];
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const dec = new TextDecoder();
  let pos = 0;
  const readVar = (): number => {
    let v = 0;
    let mul = 1;
    while (pos < buf.byteLength) {
      const b = buf[pos++]!;
      v += (b & 0x7f) * mul;
      if ((b & 0x80) === 0) return v;
      mul *= 128;
    }
    return v;
  };
  const readStr = (): string => {
    const len = readVar();
    const s = dec.decode(buf.subarray(pos, pos + len));
    pos += len;
    return s;
  };
  const readVal = (ty: string): unknown => {
    if (ty.startsWith("LowCardinality(") && ty.endsWith(")")) return readVal(ty.slice(15, -1));
    if (ty.startsWith("Nullable(") && ty.endsWith(")")) return buf[pos++]! !== 0 ? null : readVal(ty.slice(9, -1));
    if (ty === "String") return readStr();
    if (ty === "UInt64") { const v = Number(dv.getBigUint64(pos, true)); pos += 8; return v; }
    if (ty === "Int64") { const v = Number(dv.getBigInt64(pos, true)); pos += 8; return v; }
    if (ty === "Float64") { const v = dv.getFloat64(pos, true); pos += 8; return v; }
    if (ty === "UInt32") { const v = dv.getUint32(pos, true); pos += 4; return v; }
    if (ty === "Int32") { const v = dv.getInt32(pos, true); pos += 4; return v; }
    if (ty === "Float32") { const v = dv.getFloat32(pos, true); pos += 4; return v; }
    if (ty === "UInt16") { const v = dv.getUint16(pos, true); pos += 2; return v; }
    if (ty === "Int16") { const v = dv.getInt16(pos, true); pos += 2; return v; }
    if (ty === "UInt8" || ty === "Bool") return buf[pos++]!;
    if (ty === "Int8") { const v = dv.getInt8(pos); pos += 1; return v; }
    fail("E-CAPABILITY", `ops.sealedQueryStats() cannot decode RowBinary column type ${JSON.stringify(ty)}.`);
  };
  const nCols = readVar();
  const names: string[] = [];
  const types: string[] = [];
  for (let i = 0; i < nCols; i++) names.push(readStr());
  for (let i = 0; i < nCols; i++) types.push(readStr());
  const rows: Record<string, unknown>[] = [];
  while (pos < buf.byteLength) {
    const rec: Record<string, unknown> = {};
    for (let i = 0; i < nCols; i++) rec[names[i]!] = readVal(types[i]!);
    rows.push(rec);
  }
  return rows;
}

function normalizeStatRows(rawRows: readonly Record<string, unknown>[]): readonly SealedQueryStatRow[] {
  return Object.freeze(
    rawRows.map((r) =>
      Object.freeze({
        queryId: String(r["query_id"] ?? ""),
        hash: String(r["hash"] ?? ""),
        requests: Number(r["requests"] ?? 0),
        rps: Number(r["rps"] ?? 0),
        p50Ms: Number(r["p50_ms"] ?? 0),
        p95Ms: Number(r["p95_ms"] ?? 0),
        p99Ms: Number(r["p99_ms"] ?? 0),
        totalReadRows: Number(r["total_read_rows"] ?? 0),
        totalReadBytes: Number(r["total_read_bytes"] ?? 0),
        errors: Number(r["errors"] ?? 0),
      }),
    ),
  );
}

/**
 * Query ClickHouse `system.query_log` for sealed gateway traffic tagged with
 * `JSONExtractString(log_comment, 'chdf') = 'sealed'`, aggregating per `(queryId, hash)`:
 * request count, RPS, p50/p95/p99 `query_duration_ms`, total `read_rows`, `read_bytes`, and errors (ADR 0248).
 * String filters (`queryId`, `hash`) are bound as typed L8 parameters (never interpolated into SQL).
 */
export const sealedQueryStats: (
  connOrCatalog: unknown,
  options?: SealedQueryStatsOptions,
) => Promise<SealedQueryStatsResult> = /* @__PURE__ */ takes(
  "ops.sealedQueryStats",
  "2 window limit table queryId hash initialOnly approx",
  async (connOrCatalog: unknown, options: SealedQueryStatsOptions = {}): Promise<SealedQueryStatsResult> => {
    if (connOrCatalog === null || typeof connOrCatalog !== "object") {
      fail("E-CAPABILITY", "ops.sealedQueryStats() requires a live Connection, LocalConnection, Transport, or queryable session.");
    }
    const windowInput = options.window ?? "1h";
    const dur = fixedDuration(requirePositiveWindow(windowInput, "ops.sealedQueryStats")!);
    const windowSeconds = Math.max(1, Math.ceil(Number(BigInt(dur.ns)) / 1_000_000_000));
    const limit = requirePositiveInt(options.limit ?? 50, "ops.sealedQueryStats", "limit") ?? 50;
    const rawTable = options.table ?? "system.query_log";
    const tableSql = quoteOpsTable(rawTable);
    const queryIdFilter = requireOptionalString(options.queryId, "ops.sealedQueryStats", "queryId");
    const hashFilter = requireOptionalString(options.hash, "ops.sealedQueryStats", "hash");
    if (queryIdFilter !== undefined && (/[\0\r\n]/.test(queryIdFilter) || illFormed(queryIdFilter))) {
      fail("E-TYPE", "ops.sealedQueryStats({ queryId }) cannot contain control characters or lone surrogates.");
    }
    if (hashFilter !== undefined && (/[\0\r\n]/.test(hashFilter) || illFormed(hashFilter))) {
      fail("E-TYPE", "ops.sealedQueryStats({ hash }) cannot contain control characters or lone surrogates.");
    }
    const initialOnly = requireBool(options.initialOnly, true, "ops.sealedQueryStats", "initialOnly");
    const approx = requireBool(options.approx, true, "ops.sealedQueryStats", "approx");
    const qFn = approx ? "quantile" : "quantileExact";

    const isDefaultQueryLog = rawTable.trim() === "system.query_log";
    const qidExpr = "coalesce(nullIf(JSONExtractString(`log_comment`, 'queryId'), ''), JSONExtractString(`log_comment`, 'endpoint'))";
    const hashExpr = "JSONExtractString(`log_comment`, 'hash')";

    const whereParts: string[] = [
      "JSONExtractString(`log_comment`, 'chdf') = 'sealed'",
      `\`type\` IN (${SEALED_QUERY_TYPES_SQL})`,
      `\`event_time\` >= now() - toIntervalSecond(${windowSeconds})`,
    ];
    if (isDefaultQueryLog) {
      whereParts.push(`\`event_date\` >= toDate(now() - toIntervalSecond(${windowSeconds + 86_400}))`);
    }
    if (initialOnly) {
      whereParts.push("`is_initial_query` = 1");
    }

    const bindParams: Record<string, unknown> = {};
    const tplParts: string[] = [];
    const tplValues: unknown[] = [];

    const headSql =
      "SELECT\n" +
      `  ${qidExpr} AS \`query_id\`,\n` +
      `  ${hashExpr} AS \`hash\`,\n` +
      "  toUInt64(count()) AS `requests`,\n" +
      `  round(toFloat64(count()) / toFloat64(${windowSeconds}), 6) AS \`rps\`,\n` +
      `  toFloat64(${qFn}(0.5)(\`query_duration_ms\`)) AS \`p50_ms\`,\n` +
      `  toFloat64(${qFn}(0.95)(\`query_duration_ms\`)) AS \`p95_ms\`,\n` +
      `  toFloat64(${qFn}(0.99)(\`query_duration_ms\`)) AS \`p99_ms\`,\n` +
      "  toUInt64(sum(`read_rows`)) AS `total_read_rows`,\n" +
      "  toUInt64(sum(`read_bytes`)) AS `total_read_bytes`,\n" +
      "  toUInt64(countIf(`type` != 'QueryFinish' OR `exception_code` != 0)) AS `errors`\n" +
      `FROM ${tableSql}\n` +
      `WHERE ${whereParts.join("\n  AND ")}`;

    const tailSql =
      "\nGROUP BY `query_id`, `hash`\n" +
      "ORDER BY `requests` DESC, `p95_ms` DESC, `query_id` ASC, `hash` ASC\n" +
      `LIMIT ${limit}`;

    let sessionSql = headSql;
    let curTpl = headSql;
    if (queryIdFilter !== undefined) {
      sessionSql += `\n  AND ${qidExpr} = {chdf_query_id:String}`;
      bindParams["chdf_query_id"] = queryIdFilter;
      tplParts.push(`${curTpl}\n  AND ${qidExpr} = `);
      tplValues.push(queryIdFilter);
      curTpl = "";
    }
    if (hashFilter !== undefined) {
      sessionSql += `\n  AND ${hashExpr} = {chdf_hash:String}`;
      bindParams["chdf_hash"] = hashFilter;
      tplParts.push(`${curTpl}\n  AND ${hashExpr} = `);
      tplValues.push(hashFilter);
      curTpl = "";
    }
    sessionSql += tailSql;
    tplParts.push(`${curTpl}${tailSql}`);
    const hasParams = tplValues.length > 0;
    const sql = sessionSql;

    const target = connOrCatalog as {
      query?(arg: unknown, format?: string): unknown;
      queryAsync?(sqlText: string, opts?: { readonly format?: string }): Promise<unknown>;
      queryBind?(sqlText: string, params: Record<string, unknown>, format?: string): unknown;
      queryBindAsync?(sqlText: string, params: Record<string, unknown>, opts?: { readonly format?: string }): Promise<unknown>;
      execute?(req: C.TransportRequest): Promise<C.TransportResponse>;
    };

    // 1. Live `Connection` / `LocalConnection` exposing `conn.query(sql\`...\`).collect()`
    if (typeof target.query === "function" && "db" in target) {
      const tpl = Object.assign(tplParts, { raw: tplParts }) as unknown as TemplateStringsArray;
      const frame = target.query(rawSql(tpl, tplValues)) as { collect(): Promise<C.Table> };
      const tbl = await frame.collect();
      const qids = tableColumnArray(tbl, "query_id");
      const hashes = tableColumnArray(tbl, "hash");
      const reqs = tableColumnArray(tbl, "requests");
      const rpsCol = tableColumnArray(tbl, "rps");
      const p50Col = tableColumnArray(tbl, "p50_ms");
      const p95Col = tableColumnArray(tbl, "p95_ms");
      const p99Col = tableColumnArray(tbl, "p99_ms");
      const rrCol = tableColumnArray(tbl, "total_read_rows");
      const rbCol = tableColumnArray(tbl, "total_read_bytes");
      const errCol = tableColumnArray(tbl, "errors");
      const rows: SealedQueryStatRow[] = [];
      for (let i = 0; i < tbl.numRows; i++) {
        rows.push(
          Object.freeze({
            queryId: String(qids[i] ?? ""),
            hash: String(hashes[i] ?? ""),
            requests: Number(reqs[i] ?? 0),
            rps: Number(rpsCol[i] ?? 0),
            p50Ms: Number(p50Col[i] ?? 0),
            p95Ms: Number(p95Col[i] ?? 0),
            p99Ms: Number(p99Col[i] ?? 0),
            totalReadRows: Number(rrCol[i] ?? 0),
            totalReadBytes: Number(rbCol[i] ?? 0),
            errors: Number(errCol[i] ?? 0),
          }),
        );
      }
      return Object.freeze({ rows: Object.freeze(rows), windowSeconds, sql });
    }

    const parseJsonRows = (res: unknown): Record<string, unknown>[] => {
      let val: unknown = res;
      if (val && typeof val === "object" && typeof (val as { bytes?: unknown }).bytes === "function") {
        val = (val as { bytes(): Uint8Array }).bytes();
      }
      if (val instanceof Uint8Array) {
        val = new TextDecoder().decode(val);
      }
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.length === 0) return [];
        val = JSON.parse(trimmed);
      }
      if (Array.isArray(val)) return val as Record<string, unknown>[];
      if (val && typeof val === "object" && "data" in val) {
        const obj = val as { meta?: readonly { name: string }[]; data?: unknown[] };
        const rows = obj.data ?? [];
        if (rows.length > 0 && Array.isArray(rows[0]) && Array.isArray(obj.meta)) {
          const names = obj.meta.map((m) => m.name);
          return (rows as unknown[][]).map((row) => {
            const rec: Record<string, unknown> = {};
            for (let i = 0; i < names.length; i++) rec[names[i]!] = row[i];
            return rec;
          });
        }
        return rows as Record<string, unknown>[];
      }
      return [];
    };

    // 2. Live `Transport` exposing `transport.execute(req)` (RowBinaryWithNamesAndTypes or JSON/JSONCompact)
    if (typeof target.execute === "function") {
      const boundParams: readonly C.BoundParam[] = Object.entries(bindParams).map(([name, value]) => ({
        name: name as C.ParamName,
        type: "String" as C.TypeText,
        value: String(value) as C.LiteralValue,
      }));
      const compiled: C.CompiledQuery = {
        planHash: "",
        irVersion: "1",
        compilerVersion: "1",
        sql: sessionSql,
        wireSql: sessionSql,
        codec: "row_binary",
        params: boundParams,
        unbound: [],
        settings: [],
        opaque: [],
        map: [],
        relative: [],
        checks: [],
        ledger: { laws: [], entries: [] },
        format: () => sessionSql,
        toString: () => sessionSql,
      };
      const res = await target.execute({
        queryId: "ops-sealed-stats",
        query: compiled,
        small: true,
      });
      const chunks: Uint8Array[] = [];
      let totalLen = 0;
      for await (const chunk of res.batches) {
        chunks.push(chunk);
        totalLen += chunk.byteLength;
      }
      if (totalLen === 0) {
        return Object.freeze({ rows: Object.freeze([]), windowSeconds, sql });
      }
      const buf = chunks.length === 1 ? chunks[0]! : concatBytes(chunks, totalLen);
      let first = 0;
      while (first < buf.byteLength && (buf[first] === 0x20 || buf[first] === 0x09 || buf[first] === 0x0a || buf[first] === 0x0d)) first++;
      const rawRows =
        res.codec === "json_compact" || buf[first] === 0x7b || buf[first] === 0x5b
          ? parseJsonRows(buf)
          : decodeRowBinaryScalars(buf);
      return Object.freeze({ rows: normalizeStatRows(rawRows), windowSeconds, sql });
    }

    // 3. Async/sync parameterized session (`chdb.Session` or test fake) returning JSON or Uint8Array/{ bytes() }
    if (hasParams) {
      if (typeof target.queryBindAsync === "function") {
        const res = await target.queryBindAsync(sessionSql, bindParams, { format: "JSON" });
        return Object.freeze({ rows: normalizeStatRows(parseJsonRows(res)), windowSeconds, sql });
      }
      if (typeof target.queryBind === "function") {
        const res = await target.queryBind(sessionSql, bindParams, "JSON");
        return Object.freeze({ rows: normalizeStatRows(parseJsonRows(res)), windowSeconds, sql });
      }
      return fail(
        "E-CAPABILITY",
        "ops.sealedQueryStats() requires queryBindAsync/queryBind, Transport.execute, or a chdf Connection/LocalConnection when queryId or hash filters are supplied (L8).",
      );
    }
    if (typeof target.queryAsync === "function") {
      const res = await target.queryAsync(sessionSql, { format: "JSON" });
      return Object.freeze({ rows: normalizeStatRows(parseJsonRows(res)), windowSeconds, sql });
    }
    if (typeof target.queryBindAsync === "function") {
      const res = await target.queryBindAsync(sessionSql, bindParams, { format: "JSON" });
      return Object.freeze({ rows: normalizeStatRows(parseJsonRows(res)), windowSeconds, sql });
    }
    if (typeof target.query === "function") {
      const res = await target.query(sessionSql, "JSON");
      return Object.freeze({ rows: normalizeStatRows(parseJsonRows(res)), windowSeconds, sql });
    }
    if (typeof target.queryBind === "function") {
      const res = await target.queryBind(sessionSql, bindParams, "JSON");
      return Object.freeze({ rows: normalizeStatRows(parseJsonRows(res)), windowSeconds, sql });
    }

    return fail("E-CAPABILITY", "ops.sealedQueryStats() requires a live Connection, LocalConnection, Transport, or queryable session.");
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
  refreshableViewHealth,
  replicaHealth,
  diskCacheHealth,
  dictionaryHealth,
  liveQueries,
  queryErrors,
  sealedQueryStats,
});
