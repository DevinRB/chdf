// Live connection, catalog loading, dynamic/view/inline/query sources, and execution (spec §4.1, §5.5, §9).

import type {
  Auth,
  CacheHandle,
  CacheKey,
  CacheStats,
  CanonicalText,
  Capabilities,
  Catalog,
  CatalogSnapshot,
  CatalogSnapshotInput,
  ChDtype,
  Codec,
  ColumnSummary,
  CompiledQuery,
  Completeness,
  ConnectFromEnvOptions,
  ConnectOptions,
  ConnectUrlOptions,
  Connection,
  ConnectionPlugin,
  DescribeOptions,
  DoctorReport,
  DomainValue,
  Estimate,
  ExecOptions,
  ExecResult,
  ExecStatement,
  InsertCellError,
  InsertCheckRule,
  InsertOptions,
  InsertResult,
  Ledger,
  Observations,
  OverflowMode,
  PluginContext,
  Profile,
  QuarantinedRow,
  QueryBudget,
  QueryEvent,
  QueryOperation,
  QuerySummary,
  ResultColumn,
  ResultMeta,
  RetryOptions,
  RoleOverlayInput,
  SourceMapEntry,
  Table as ResultTable,
  TableInfo,
  TableName,
  Transport,
  TransportRequest,
  ValueItem,
  ValueList,
  ValuesOptions,
  WriteOptions,
} from "../spec/contracts.ts";
import {
  DEFAULT_DISCOVERY_ROWS,
  DEFAULT_DISCOVERY_TABLES,
  DEFAULT_MEMORY_CACHE_BYTES,
  MemoryCache,
  PersistentCache,
  decodeTaggedJson,
  encodeTaggedJson,
  identityOfAuth,
  serializeCacheKey,
  validateBudget,
  validateCacheOptions,
} from "./cache.ts";
import { buildResolvedDictionaries, catalog as buildCatalog } from "./catalog.ts";
import { paramName } from "./classify.ts";
import { getArrowCodec } from "./codec.ts";
import { ChdfError, attachErrorLocation, fail, notYet } from "./errors.ts";
import { approximateColumns, lawText } from "./evidence.ts";
import {
  attachRequestLimits,
  attachRequestObserver,
  BoundedLruTtlMap,
  emitEvent,
  failResultBytesBudget,
  failResultRowsBudget,
  mapServerErrorLocation,
  randomQueryId,
  resolveTraceparentValue,
  validateArrowCompression,
  validateCacheMode,
  validateInvalidationFilter,
  validateQueryId,
  validateTraceparent,
  validateTraceparentHook,
  type CacheEntryTags,
} from "./http-wire.ts";
import { Ex, Placeholder, count as countImpl, dictGetImpl, lit, row } from "./expr.ts";
import { attachCompiledDisplay, attachInspectHooks, formatEstimate, formatProfile, formatTablePreview, formatValueList } from "./format.ts";
import { catalogSources } from "./info.ts";
import { EXEC_OPT_KEYS, Fr, Table, UnopenedTable, adviseCapped, attachFrame, boundFrame, boundLimitFrame, cacheOf, compiledInsertTarget, execOf, factsOf, pluginViewOf, proofOf, sourceColsOf, sourceFrame, type FrameExecutor } from "./frame.ts";
import {
  bindExecStatement,
  buildDeadLetterJsonEachRow,
  buildInsertSql,
  columnInfosToSchema,
  encodeJsonEachRow,
  isAsyncIterable,
  isResultTable,
  resolveInsertColumns,
  resolveInsertTarget,
  validateAndPackRowsWithOptions,
  validateTableBatch,
  type ResolvedInsertTarget,
  type TargetSchemaCol,
} from "./insert.ts";
import { typeOf } from "./load.ts";
import type { PlanNode } from "./plan.ts";
import { getTenantRlsPluginConfig, isSameTenantValue, type TenantRlsPluginConfig } from "./plugins.ts";
import { OVERFLOW_SETTING_NAME, buildDoctorReport, defaultCapabilities, type DoctorDiagnostic } from "./probe.ts";
import type { Row as PullRow } from "./pull.ts";
import { BYTE_SIZE, IS_DETACHED, SLICE, WITH_META, unwrapDtype, type TableImpl } from "./result.ts";
import { decodeRowBinary, decodeRowBinaryRaw, parseDtype } from "./rowbinary.ts";
import { isValidUtf8 } from "./dtype.ts";
import { registerTableRTypes, registerTableSemantics, tableSemantics } from "./semantics.ts";
import { needsWireCast, quote as quoteIdent, registerInlineHexCols, slotType, sourceKey, userName, wireTypeText, type BoundParam, type Col, type Compiled, type CompiledCheck, type ParamInfo } from "./sql.ts";
import { given, isPlainObject, takes } from "./takes.ts";
import {
  HTTP_SESSION_PARAMS,
  Scheduler,
  concatBytes,
  createDirectTransport,
  getDirectWriter,
  parseOptionalTimeoutMs,
  responseMeta,
  validateLogComment,
  validateRetryOptions,
  validateUserSettings,
  type TransportWriter,
} from "./transport.ts";
import { irTypeText, nullable, t, type RType, type TypeSpecImpl } from "./types.ts";
import { canonical, canonicalizeInlineRows, markPrecanonicalizedInline, type Canonical, type InlineColSpec } from "./value.ts";
import { validateBaseUrl, validateDatabaseName, validateHeaders, wireParams } from "./wire.ts";

const F = Object.freeze;
/** Fresh random `query_id` per execution (#452); called only on Promise-returning paths (L10). */
const makeQueryId = (): string => randomQueryId("chdf");

async function readAllBatches(
  batches: AsyncIterable<Uint8Array>,
  maxBytes?: number,
  onChunk?: (chunk: Uint8Array) => void,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of batches) {
    if (!chunk.length) continue;
    total += chunk.length;
    if (maxBytes !== undefined && total > maxBytes) {
      failResultBytesBudget(total, maxBytes);
    }
    onChunk?.(chunk);
    chunks.push(chunk);
  }
  return concatBytes(chunks);
}

/** Allocate a fresh plain Uint8Array copy (safe even when `src` is a Node Buffer whose `.slice()` is a zero-copy view). */
function copyBytes(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(src.byteLength);
  out.set(src);
  return out;
}

const INLINE_INT32_MIN = -2_147_483_648n;
const INLINE_INT32_MAX = 2_147_483_647n;
const INLINE_INT64_MIN = -(1n << 63n);
const INLINE_INT64_MAX = (1n << 63n) - 1n;
const INLINE_INT128_MIN = -(1n << 127n);
const INLINE_INT128_MAX = (1n << 127n) - 1n;

const isDecimalLike = (v: unknown): v is { readonly unscaled: bigint; readonly scale: number } =>
  v !== null && typeof v === "object" && typeof (v as { unscaled?: unknown }).unscaled === "bigint" && typeof (v as { scale?: unknown }).scale === "number";

const isDateLike = (v: unknown): v is { readonly days: number; toISOString(): string } =>
  v !== null &&
  typeof v === "object" &&
  typeof (v as { days?: unknown }).days === "number" &&
  typeof (v as { toISOString?: unknown }).toISOString === "function" &&
  !("ticks" in v);

const isInstantLike = (v: unknown): v is { readonly ticks: bigint; readonly precision: number; readonly tz?: string; toISOString(): string } =>
  v !== null &&
  typeof v === "object" &&
  typeof (v as { ticks?: unknown }).ticks === "bigint" &&
  typeof (v as { precision?: unknown }).precision === "number" &&
  typeof (v as { toISOString?: unknown }).toISOString === "function";

function inferInlineColSpec(values: readonly unknown[], colName: string, what: string): TypeSpecImpl {
  let hasNull = false;
  let nonNull = 0;
  let allBool = true;
  let allInt = true;
  let anyBigInt = false;
  let allFloat = true;
  let allString = true;
  let allDate = true;
  let allTime = true;
  let allDecimal = true;
  let allArray = true;
  let minInt: bigint | undefined;
  let maxInt: bigint | undefined;
  let decScale: number | undefined;
  let maxPrec = 0;
  const arrElems: unknown[] = [];

  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || v === undefined) {
      hasNull = true;
      continue;
    }
    nonNull++;
    if (Array.isArray(v)) {
      allBool = allInt = allFloat = allString = allDate = allTime = allDecimal = false;
      for (const el of v) arrElems.push(el);
      continue;
    }
    allArray = false;
    if (typeof v === "boolean") {
      allInt = allFloat = allString = allDate = allTime = allDecimal = false;
    } else if (typeof v === "bigint") {
      allBool = allString = allDate = allTime = allDecimal = false;
      anyBigInt = true;
      if (minInt === undefined || v < minInt) minInt = v;
      if (maxInt === undefined || v > maxInt) maxInt = v;
      if (v < -9_007_199_254_740_991n || v > 9_007_199_254_740_991n) allFloat = false;
    } else if (typeof v === "number") {
      allBool = allString = allDate = allTime = allDecimal = false;
      if (Number.isInteger(v) && Number.isSafeInteger(v)) {
        const bi = BigInt(v);
        if (minInt === undefined || bi < minInt) minInt = bi;
        if (maxInt === undefined || bi > maxInt) maxInt = bi;
      } else {
        allInt = false;
      }
    } else if (typeof v === "string") {
      allBool = allInt = allFloat = allDate = allTime = allDecimal = false;
    } else if (v instanceof Date) {
      allBool = allInt = allFloat = allString = allDate = allDecimal = false;
      if (3 > maxPrec) maxPrec = 3;
    } else if (isDateLike(v)) {
      allBool = allInt = allFloat = allString = allTime = allDecimal = false;
    } else if (isInstantLike(v)) {
      allBool = allInt = allFloat = allString = allDate = allDecimal = false;
      if (v.precision > maxPrec) maxPrec = v.precision;
    } else if (isDecimalLike(v)) {
      allBool = allInt = allFloat = allString = allDate = allTime = false;
      if (decScale === undefined) decScale = v.scale;
      else if (decScale !== v.scale) allDecimal = false;
    } else {
      allBool = allInt = allFloat = allString = allDate = allTime = allDecimal = false;
    }
  }

  let base: TypeSpecImpl;
  if (nonNull === 0) {
    return t.Nullable(t.String);
  } else if (allArray) {
    if (hasNull) {
      fail("E-TYPE", `${what}: ClickHouse forbids Nullable(Array(...)) for column ${JSON.stringify(colName)}.`, {
        suggestion: "Pass explicit column types or replace null array cells with [].",
      });
    }
    const itemSpec = arrElems.length === 0 ? t.String : inferInlineColSpec(arrElems, colName, what);
    return t.Array(itemSpec);
  } else if (allBool) {
    base = t.Bool;
  } else if (allInt && minInt !== undefined && maxInt !== undefined) {
    if (!anyBigInt && minInt >= INLINE_INT32_MIN && maxInt <= INLINE_INT32_MAX) base = t.Int32;
    else if (minInt >= INLINE_INT64_MIN && maxInt <= INLINE_INT64_MAX) base = t.Int64;
    else if (minInt >= INLINE_INT128_MIN && maxInt <= INLINE_INT128_MAX) base = t.Int128;
    else fail("E-TYPE", `${what}: integer values in column ${JSON.stringify(colName)} exceed Int128 range; pass explicit columns.`);
  } else if (allFloat) {
    base = t.Float64;
  } else if (allString) {
    base = t.String;
  } else if (allDate) {
    base = t.Date32;
  } else if (allTime) {
    base = t.DateTime64(Math.min(9, Math.max(0, maxPrec)) as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9, "UTC");
  } else if (allDecimal && decScale !== undefined) {
    base = t.Decimal(38, decScale);
  } else {
    fail("E-TYPE", `${what}: cannot infer a single ClickHouse type for column ${JSON.stringify(colName)} from mixed or unsupported JS values.`, {
      suggestion: "Pass an explicit column schema using t.* specs.",
    });
  }
  return hasNull ? t.Nullable(base) : base;
}

/** Infer `TypeSpecImpl` columns from JS row objects for 1-arg `Connection.inline(rows)` and `LocalConnection.loadTable()` (decision 0186). */
export function inferInlineSpecs(rows: readonly unknown[], what = "inline()"): Record<string, TypeSpecImpl> {
  if (!Array.isArray(rows)) fail("E-TYPE", `${what} takes an array of row objects.`);
  if (rows.length === 0) {
    fail("E-TYPE", `${what} requires a non-empty row array when columns are omitted.`, {
      suggestion: `Pass an explicit column schema, e.g. ${what === "inline()" ? "conn.inline([], { id: t.Int32 })" : "conn.loadTable(name, [], { columns: { id: t.Int32 } })"}.`,
    });
  }
  const colNames: string[] = [];
  const seen = new Set<string>();
  const objects: Record<string, unknown>[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r === null || typeof r !== "object" || Array.isArray(r)) {
      fail("E-TYPE", `${what} row ${i} must be an object.`);
    }
    const rec = r as Record<string, unknown>;
    objects.push(rec);
    for (const k of Object.keys(rec)) {
      if (!seen.has(k)) {
        seen.add(k);
        colNames.push(userName(k, "A column"));
      }
    }
  }
  if (colNames.length === 0) {
    fail("E-TYPE", `${what} requires at least one column.`);
  }
  const specs: Record<string, TypeSpecImpl> = Object.create(null) as Record<string, TypeSpecImpl>;
  for (const name of colNames) {
    specs[name] = inferInlineColSpec(objects.map((rowObj) => (Object.hasOwn(rowObj, name) ? rowObj[name] : undefined)), name, what);
  }
  return specs;
}

function bindExecParams(frame: Fr, execOptions?: ExecOptions): Fr {
  return execOptions?.params === undefined ? frame : frame.bind(execOptions.params as Record<string, unknown>);
}

/** Infer a literal Node for one argument of `connection.view(name, args)`. */
function viewArgNode(key: string, value: unknown): ReturnType<typeof lit> {
  if (value instanceof Ex) return row(value, `view argument ${JSON.stringify(key)}`).node;
  if (typeof value === "boolean") return lit(value, t.Bool.rt);
  if (typeof value === "bigint") return lit(value, t.Int64.rt);
  if (typeof value === "number") return lit(value, Number.isSafeInteger(value) ? t.Int64.rt : t.Float64.rt);
  if (typeof value === "string") return lit(value, t.String.rt);
  if (value instanceof Date) return lit(value, t.DateTime64(3, "UTC").rt);
  if (isDateLike(value)) return lit(value, t.Date32.rt);
  if (isInstantLike(value)) return lit(value, t.DateTime64(value.precision, "UTC").rt);
  if (isDecimalLike(value)) {
    const digits = (value.unscaled < 0n ? -value.unscaled : value.unscaled).toString().length;
    const minP = Math.max(digits, value.scale + 1, 1);
    if (minP > 76) fail("E-TYPE", `view argument ${JSON.stringify(key)} exceeds Decimal256 precision.`);
    return lit(value, t.Decimal(minP <= 38 ? 38 : 76, value.scale).rt);
  }
  return fail("E-TYPE", value === null ? `view argument ${JSON.stringify(key)} cannot be null without a typed expression.` : `Unsupported value for view argument ${JSON.stringify(key)}.`);
}

type TransportRequestExtras = Pick<import("../spec/contracts.ts").TransportRequest, "headerTimeout" | "timeout" | "logComment" | "headers" | "traceparent" | "retry">;

const nowTimer = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

function extractPlanAliases(root: PlanNode): readonly string[] {
  const out = new Set<string>();
  const stack: PlanNode[] = [root];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur.kind === "scan") {
      out.add(`${cur.database}.${cur.table}`);
      out.add(cur.table);
    } else if (cur.kind === "view") {
      out.add(`${cur.database}.${cur.name}`);
      out.add(cur.name);
    }
    if ("source" in cur && cur.source) stack.push(cur.source);
    if ("left" in cur && cur.left) stack.push(cur.left);
    if ("right" in cur && cur.right) stack.push(cur.right);
    if ("inputs" in cur && Array.isArray(cur.inputs)) {
      for (const inp of cur.inputs) stack.push(inp);
    }
  }
  return Object.freeze([...out].sort());
}

/** Run one internal metadata or check SQL query through a Transport returning wire response, bytes, and decoded rows. */
async function runMetadataQueryRaw(
  transport: Transport,
  sql: string,
  params: readonly { readonly name: string; readonly type: string; readonly value: unknown }[] = [],
  signal?: AbortSignal,
  settings: readonly (readonly [string, string])[] = [],
  extras?: TransportRequestExtras,
  queryIdOverride?: string,
  prepareReq?: (req: TransportRequest) => void,
  externalTables?: CompiledQuery["externalTables"],
  transformQuery?: (q: CompiledQuery) => CompiledQuery,
) {
  let query = {
    planHash: "meta", irVersion: "0.5.0", compilerVersion: "0.0.0", sql,
    wireSql: `${sql} FORMAT RowBinaryWithNamesAndTypes`, codec: "row_binary",
    params: params as CompiledQuery["params"], unbound: [], settings,
    opaque: [], map: [], relative: [], checks: [], ledger: { laws: [], entries: [] },
    ...(externalTables?.length ? { externalTables } : {}),
  } as unknown as CompiledQuery;
  attachCompiledDisplay(query);
  if (transformQuery) query = transformQuery(query);
  const req: TransportRequest = { queryId: queryIdOverride ?? makeQueryId(), query, small: true, ...(signal ? { signal } : {}), ...(extras ?? {}) };
  prepareReq?.(req);
  const response = await transport.execute(req);
  const bytes = await readAllBatches(response.batches);
  const decStart = nowTimer();
  const decoded = decodeRowBinaryRaw(bytes);
  const decodeMs = Math.max(0, Math.round(nowTimer() - decStart));
  return { response, bytes, decoded, decodeMs, query };
}

/** Run one internal metadata or check SQL query through a Transport and decode RowBinaryWithNamesAndTypes. */
async function runMetadataQuery(
  transport: Transport,
  sql: string,
  params: readonly { readonly name: string; readonly type: string; readonly value: unknown }[] = [],
  signal?: AbortSignal,
  settings: readonly (readonly [string, string])[] = [],
  extras?: TransportRequestExtras,
  queryIdOverride?: string,
  externalTables?: CompiledQuery["externalTables"],
) {
  return (await runMetadataQueryRaw(transport, sql, params, signal, settings, extras, queryIdOverride, undefined, externalTables)).decoded;
}

const autoOmitFrames = new WeakMap<Fr, Fr>();

/** Compile a frame for terminal execution: reject missing required params and omit unbound optional params (S26, §10). */
function compileForExec(frame: Fr, codec: Codec, nowIso: string, rewrites = true): Compiled {
  let compiled = frame.sql({ codec, now: nowIso, rewrites });
  const missingReq = compiled.unbound.filter((p) => p.required);
  if (missingReq.length) fail("E-UNBOUND", `Required parameter${missingReq.length > 1 ? "s" : ""} not bound: ${missingReq.map((p) => p.name).join(", ")} (S26).`);
  const unboundOpt = compiled.unbound.filter((p) => !p.required);
  if (unboundOpt.length) {
    let omitted = autoOmitFrames.get(frame);
    if (!omitted) {
      const omit: Record<string, undefined> = {};
      for (const p of unboundOpt) omit[p.name] = undefined;
      omitted = frame.bind(omit);
      autoOmitFrames.set(frame, omitted);
    }
    compiled = omitted.sql({ codec, now: nowIso, rewrites });
  }
  return compiled;
}

interface CheckTrackHooks {
  readonly baseQueryId?: string;
  readonly planHash?: string;
  readonly reqExtras?: TransportRequestExtras;
  readonly startCheck: (queryId: string, planHash?: string) => {
    readonly prepareReq: (req: TransportRequest) => void;
    readonly setCodecAndDecodeMs: (codec: string, decodeMs: number) => void;
    readonly finish: (wireInfo: ReturnType<typeof responseMeta.get>, bytes: number, rows?: number) => void;
    readonly fail: (err: unknown) => unknown;
  };
}

const RUNTIME_CHECK_SUGGESTION = "Correct or filter the rows that violate the law, or remove the claim if it does not hold on this data.";
const JOIN_VALIDATE_SUGGESTION = "Deduplicate or filter the violating side before joining, or relax the join expect/validate claim.";

function failRuntimeCheck(chk: CompiledCheck): never {
  if (chk.join) {
    const keys = chk.join.keys.map((k) => JSON.stringify(k)).join(", ");
    fail(
      "E-LAW",
      `Runtime check failed: the ${chk.join.side} side of the join on ${keys} has duplicate keys (violates ${lawText(chk.law)}).`,
      { suggestion: JOIN_VALIDATE_SUGGESTION },
    );
  }
  fail("E-LAW", `Runtime check failed: data violates ${lawText(chk.law)}.`, { suggestion: RUNTIME_CHECK_SUGGESTION });
}

/** Execute pending runtime law / join validation checks (§8.3, §8.4, decision 0049), throwing E-LAW on violation. */
async function runChecks(
  transport: Transport,
  checks: readonly CompiledCheck[],
  signal?: AbortSignal,
  track?: CheckTrackHooks,
  settings: readonly (readonly [string, string])[] = [],
  externalTables?: CompiledQuery["externalTables"],
): Promise<void> {
  for (let i = 0; i < checks.length; i++) {
    const chk = checks[i]!;
    const usedExt = externalTables?.length ? externalTables.filter((e) => chk.sql.includes(`\`${e.name}\``)) : undefined;
    if (!track) {
      const res = await runMetadataQuery(transport, chk.sql, chk.params, signal, settings, undefined, undefined, usedExt);
      if ((res.rows > 0 ? BigInt(res.columns[0]!.readValue(0) as bigint | number) : 0n) > 0n) {
        failRuntimeCheck(chk);
      }
      continue;
    }
    const base = track.baseQueryId;
    const chkQueryId = base && base.length + 6 <= 120 ? `${base}-c${i + 1}` : makeQueryId();
    const hooks = track.startCheck(chkQueryId, track.planHash);
    let res: Awaited<ReturnType<typeof runMetadataQueryRaw>>["decoded"];
    try {
      const raw = await runMetadataQueryRaw(
        transport,
        chk.sql,
        chk.params,
        signal,
        settings,
        track.reqExtras,
        chkQueryId,
        hooks.prepareReq,
        usedExt,
      );
      hooks.setCodecAndDecodeMs(raw.response.codec, raw.decodeMs);
      hooks.finish(responseMeta.get(raw.response), raw.bytes.byteLength, raw.decoded.rows);
      res = raw.decoded;
    } catch (err) {
      throw hooks.fail(err);
    }
    if ((res.rows > 0 ? BigInt(res.columns[0]!.readValue(0) as bigint | number) : 0n) > 0n) {
      failRuntimeCheck(chk);
    }
  }
}

/** Strip `pending` from checked laws after runtime checks pass (§8.3). */
function resolveLedger(ledger: Ledger): Ledger {
  if (!ledger.laws.some((l) => l.pending)) return ledger;
  return F({ laws: F(ledger.laws.map((l) => (l.pending ? (() => { const { pending: _p, ...rest } = l; return F(rest); })() : l))), entries: ledger.entries });
}

function collectSources(root: PlanNode): readonly string[] {
  const out = new Set<string>();
  const walk = (node: PlanNode): void => {
    if (node.kind === "scan") out.add(`${node.database}.${node.table}`);
    else if (node.kind === "view") out.add(`${node.database}.${node.name}`);
    else if (node.kind === "inline") out.add("inline");
    else if (node.kind === "rawQuery") out.add("query");
    else if (node.kind === "join" || node.kind === "asofJoin") { walk(node.left); walk(node.right); }
    else if (node.kind === "union") for (const inp of node.inputs) walk(inp);
    else walk(node.source);
  };
  walk(root);
  return [...out];
}

/** Expected offline schema for `meta.schemaDrift` (§6.2). */
function expectedColumnsOf(frame: Fr): readonly ResultColumn[] | undefined {
  const list: ResultColumn[] = [];
  for (const c of frame.cols) {
    if (c.rt.kind === "any" || c.rt.kind === "opaque") continue;
    const typeText = needsWireCast(c.rt)
      ? wireTypeText(c.rt)
      : c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text;
    if (!typeText) continue;
    list.push({ name: c.name, typeText, dtype: parseDtype(typeText) });
  }
  return list.length ? list : undefined;
}

/** Stable cell stringification for `verify: "differential"` table equality checks (L3). */
function cellKey(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "number") return Number.isNaN(v) ? "NaN" : Object.is(v, -0) ? "-0" : `n:${v}`;
  if (typeof v === "bigint") return `b:${v}`;
  if (typeof v === "boolean") return v ? "t" : "f";
  if (typeof v === "string") return `s:${JSON.stringify(v)}`;
  if (v instanceof Uint8Array) return `u8:${Array.from(v).join(",")}`;
  if (Array.isArray(v)) return `[${v.map(cellKey).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("unscaled" in o && "scale" in o) return `dec:${String(o["unscaled"])}/${String(o["scale"])}`;
    if ("ticks" in o && "precision" in o) return `ts:${String(o["ticks"])}/${String(o["precision"])}`;
    if ("days" in o && typeof o["days"] === "number") return `d:${o["days"]}`;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${cellKey(o[k])}`).join(",")}}`;
  }
  return String(v);
}

function tablesEqual(a: ResultTable, b: ResultTable, ordered: boolean): boolean {
  if (a.numRows !== b.numRows || a.columns.length !== b.columns.length || a.columns.some((c, i) => c.name !== b.columns[i]!.name || c.typeText !== b.columns[i]!.typeText)) return false;
  const colsA = a.columns.map((c) => a.col(c.name as never)), colsB = b.columns.map((c) => b.col(c.name as never));
  const rowStr = (cols: readonly { get(r: number): unknown }[], r: number) => cols.map((c) => cellKey(c.get(r))).join("\u001f");
  const rowsA = Array.from({ length: a.numRows }, (_, r) => rowStr(colsA, r));
  const rowsB = Array.from({ length: b.numRows }, (_, r) => rowStr(colsB, r));
  if (!ordered) { rowsA.sort(); rowsB.sort(); }
  return rowsA.every((row, i) => row === rowsB[i]);
}

const isoOf = (v: object): string | undefined =>
  "toISOString" in v && typeof (v as { toISOString: unknown }).toISOString === "function" ? (v as { toISOString(): string }).toISOString() : undefined;

/** Render a human-readable table for `show()`, highlighting any non-complete result prominently (§9.5). */
function formatTableForShow(table: ResultTable): string {
  return formatTablePreview(table, { maxRows: table.numRows });
}

const isDeniedOrMissing = (err: unknown): boolean =>
  err instanceof ChdfError &&
  err.code === "E-SERVER" &&
  (err.server?.code === 497 ||
    err.server?.code === 60 ||
    err.httpStatus === 403 ||
    err.httpStatus === 404 ||
    /ACCESS_DENIED|Not enough privileges|UNKNOWN_TABLE/i.test(err.message));

const rawToPullRows = (res: Awaited<ReturnType<typeof runMetadataQuery>>): PullRow[] => {
  const colNames = res.columns.map((c) => c.info.name);
  const rows: PullRow[] = new Array(res.rows);
  for (let r = 0; r < res.rows; r++) {
    const row: Record<string, string | null> = Object.create(null) as Record<string, string | null>;
    for (let c = 0; c < colNames.length; c++) {
      const val = res.columns[c]!.readValue(r);
      row[colNames[c]!] = val === null || val === undefined ? null : String(val);
    }
    rows[r] = row;
  }
  return rows;
};

/** Pull a CatalogSnapshot from ClickHouse system tables & definitions using `snapshotOf` (§4.1). */
const isTooManyRows = (err: unknown): boolean =>
  err instanceof ChdfError &&
  err.code === "E-SERVER" &&
  (err.server?.code === 158 ||
    err.server?.code === 396 ||
    /TOO_MANY_ROWS/i.test(err.message));

export async function introspectSnapshot(
  transport: Transport,
  capabilities: Capabilities,
  databases?: readonly string[],
  signal?: AbortSignal,
  includeFunctions = true,
  sequential = false,
): Promise<CatalogSnapshot> {
  const { FUNCTIONS_WITH_SIGNATURE_SQL, STATEMENTS, snapshotOf } = await import("./pull-runtime.ts");
  const targetDbs = databases?.length
    ? [...databases]
    : [await runMetadataQuery(transport, "SELECT currentDatabase() AS db", [], signal).then((r) => (r.rows > 0 ? String(r.columns[0]!.readValue(0)) : "default"))];
  const dbsParam = [{ name: "databases", type: "Array(String)", value: targetDbs }];

  const fetchTables = async (): Promise<PullRow[]> => {
    try {
      return rawToPullRows(await runMetadataQuery(transport, STATEMENTS.tables, dbsParam, signal));
    } catch (err) {
      if (!isDeniedOrMissing(err)) throw err;
      const fallbackSql = STATEMENTS.tables.replace("create_table_query AS definition", "'' AS definition");
      return rawToPullRows(await runMetadataQuery(transport, fallbackSql, dbsParam, signal));
    }
  };

  const optionalSystemMeta = async (sqlText: string, requiredCols: readonly string[]): Promise<PullRow[] | undefined> => {
    try {
      const res = await runMetadataQuery(transport, sqlText, [], signal);
      const colNames = new Set(res.columns.map((c) => c.info.name));
      if (!requiredCols.every((c) => colNames.has(c))) return undefined;
      return rawToPullRows(res);
    } catch (err) {
      if (isDeniedOrMissing(err) || isTooManyRows(err)) return undefined;
      throw err;
    }
  };

  const fetchFunctions = async (): Promise<PullRow[] | undefined> => {
    if (!includeFunctions) return undefined;
    try {
      const res = await runMetadataQuery(transport, FUNCTIONS_WITH_SIGNATURE_SQL, [], signal);
      const colNames = new Set(res.columns.map((c) => c.info.name));
      if (!colNames.has("name") || !colNames.has("aggregate")) return undefined;
      return rawToPullRows(res);
    } catch (err) {
      if (err instanceof ChdfError && err.code === "E-SERVER" && (err.server?.code === 47 || /UNKNOWN_IDENTIFIER|Missing columns.*signature/i.test(err.message))) {
        return optionalSystemMeta(STATEMENTS.functions, ["name", "aggregate"]);
      }
      if (isDeniedOrMissing(err) || isTooManyRows(err)) return undefined;
      throw err;
    }
  };

  let rawTables: PullRow[];
  let rawColumns: PullRow[];
  let functions: PullRow[] | undefined;
  let combinators: PullRow[] | undefined;
  if (sequential) {
    rawTables = await fetchTables();
    rawColumns = await runMetadataQuery(transport, STATEMENTS.columns, dbsParam, signal).then(rawToPullRows);
    functions = await fetchFunctions();
    combinators = includeFunctions ? await optionalSystemMeta(STATEMENTS.combinators, ["name"]) : undefined;
  } else {
    [rawTables, rawColumns, functions, combinators] = await Promise.all([
      fetchTables(),
      runMetadataQuery(transport, STATEMENTS.columns, dbsParam, signal).then(rawToPullRows),
      fetchFunctions(),
      includeFunctions ? optionalSystemMeta(STATEMENTS.combinators, ["name"]) : Promise.resolve(undefined),
    ]);
  }

  const tables: PullRow[] = rawTables.map((r) => ({
    ...r,
    rows: r["rows"] ?? r["total_rows"] ?? null,
    bytes: r["bytes"] ?? r["total_bytes"] ?? null,
    definition: r["definition"] ?? r["create_table_query"] ?? null,
  }));

  const columns: PullRow[] = rawColumns.map((r) => ({
    ...r,
    ordinal: r["ordinal"] ?? r["position"] ?? "0",
    sorting: r["sorting"] ?? r["is_in_sorting_key"] ?? "0",
    primary: r["primary"] ?? r["is_in_primary_key"] ?? "0",
    partition: r["partition"] ?? r["is_in_partition_key"] ?? "0",
    sampling: r["sampling"] ?? r["is_in_sampling_key"] ?? "0",
    compressed: r["compressed"] ?? r["data_compressed_bytes"] ?? null,
    default_kind: r["default_kind"] ?? "",
  }));

  return snapshotOf({
    serverVersion: capabilities.serverVersion,
    pulledAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    tables,
    columns,
    ...(functions ? { functions } : {}),
    ...(combinators ? { combinators } : {}),
  });
}

/** Format a decoded JS cell value as canonical text for `Profile` min/max/top (§3.1 rule 3, §4.4). */
function canonicalTextValue(val: unknown): CanonicalText | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") return (Object.is(val, -0) ? "0" : String(val)) as CanonicalText;
  if (val instanceof Uint8Array) return new TextDecoder().decode(val) as CanonicalText;
  if (Array.isArray(val)) return `[${val.map((v) => canonicalTextValue(v) ?? "null").join(",")}]` as CanonicalText;
  if (val instanceof Map) return `{${[...val.entries()].map(([k, v]) => `${JSON.stringify(canonicalTextValue(k))}:${JSON.stringify(canonicalTextValue(v))}`).join(",")}}` as CanonicalText;
  if (typeof val === "object") return (isoOf(val) ?? String(val)) as CanonicalText;
  return String(val) as CanonicalText;
}

const isOrderable = (d: ChDtype): boolean => /^(int|float|decimal|bool|string|date|datetime|datetime64|uuid|ipv4|ipv6)$/.test(unwrapDtype(d).kind);
const isNumeric = (d: ChDtype): boolean => /^(int|float|decimal)$/.test(unwrapDtype(d).kind);

function needsWireCastDtype(d: ChDtype): boolean {
  if (d.kind === "nullable" || d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") {
    return needsWireCastDtype(d.inner);
  }
  if (d.kind === "opaque" || d.kind === "json") return true;
  if (d.kind === "array") return needsWireCastDtype(d.item);
  if (d.kind === "map") return needsWireCastDtype(d.key) || needsWireCastDtype(d.value);
  if (d.kind === "tuple") return d.elements.some((el) => needsWireCastDtype(el.dtype));
  return false;
}

function wireProjectDtype(expr: string, d: ChDtype, depth = 0): string {
  if (d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") {
    return wireProjectDtype(expr, d.inner, depth);
  }
  if (!needsWireCastDtype(d)) return expr;
  if (d.kind === "nullable") {
    const inner = unwrapDtype(d.inner);
    if (inner.kind === "opaque" || inner.kind === "json") return `toString(${expr})`;
    return `if(isNull(${expr}), NULL, ${wireProjectDtype(`assumeNotNull(${expr})`, d.inner, depth)})`;
  }
  if (d.kind === "opaque" || d.kind === "json") return `toString(${expr})`;
  if (d.kind === "array") {
    const v = `_chdf_x${depth}`;
    return `arrayMap(${v} -> ${wireProjectDtype(v, d.item, depth + 1)}, ${expr})`;
  }
  if (d.kind === "map") {
    const k = `_chdf_k${depth}`;
    const v = `_chdf_v${depth}`;
    const kExpr = needsWireCastDtype(d.key) ? wireProjectDtype(k, d.key, depth + 1) : k;
    const vExpr = needsWireCastDtype(d.value) ? wireProjectDtype(v, d.value, depth + 1) : v;
    return `mapApply((${k}, ${v}) -> (${kExpr}, ${vExpr}), ${expr})`;
  }
  if (d.kind === "tuple") {
    const elems = d.elements.map((el, i) => {
      const elemExpr = `tupleElement(${expr}, ${i + 1})`;
      return needsWireCastDtype(el.dtype) ? wireProjectDtype(elemExpr, el.dtype, depth + 1) : elemExpr;
    });
    return `tuple(${elems.join(", ")})`;
  }
  return expr;
}

function canonicalHeaders(headers?: Readonly<Record<string, string>>): string {
  if (!headers) return "";
  const entries = Object.entries(headers);
  if (!entries.length) return "";
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return JSON.stringify(entries);
}

function mergeSettings(
  base: readonly (readonly [string, string])[],
  extras: readonly (readonly [string, string])[],
): readonly (readonly [string, string])[] {
  if (!extras.length) return base;
  if (!base.length) return Object.freeze(extras.map(([k, v]) => Object.freeze([k, v] as const)));
  const map = new Map<string, string>(base);
  for (const [k, v] of extras) map.set(k, v);
  return Object.freeze([...map.entries()].map(([k, v]) => Object.freeze([k, v] as const)));
}

/** Override every changeable non-throw overflow mode that has a finite limit to `'throw'` (L6/overflow, §9.5). */
function overflowThrowSettings(capabilities: Capabilities, skipRead: boolean): [string, string][] {
  const out: [string, string][] = [];
  for (const ov of capabilities.overflow) {
    if (ov.value !== "throw" && ov.limit !== null && ov.changeable && !(skipRead && (ov.mode === "read" || ov.mode === "read_leaf"))) {
      out.push([OVERFLOW_SETTING_NAME[ov.mode], "throw"]);
    }
  }
  return out;
}

const BUDGET_SETTINGS: readonly (readonly [keyof QueryBudget, string, string])[] = [
  ["maxScanRows", "max_rows_to_read", "read_overflow_mode"],
  ["maxScanBytes", "max_bytes_to_read", "read_overflow_mode"],
  ["maxSeconds", "max_execution_time", "timeout_overflow_mode"],
  ["maxResultRows", "max_result_rows", "result_overflow_mode"],
  ["maxResultBytes", "max_result_bytes", "result_overflow_mode"],
];

/** Translate `QueryBudget` limits into changeable ClickHouse server settings (§11.1). */
function budgetServerSettings(budget: QueryBudget, capabilities: Capabilities, isDiscoveryBounded: boolean): [string, string][] {
  if (isDiscoveryBounded) return [];
  const can = (name: string): boolean => capabilities.settings.some((s) => s.name === name && s.changeable);
  const modeOk = (modeSetting: string): boolean => {
    const st = capabilities.settings.find((s) => s.name === modeSetting);
    return st === undefined || st.changeable || st.value === "throw";
  };
  const out: [string, string][] = [];
  for (const [k, limitSetting, modeSetting] of BUDGET_SETTINGS) {
    if (budget[k] !== undefined) {
      const isResult = k === "maxResultRows" || k === "maxResultBytes";
      if (can(limitSetting) && (!isResult || modeOk(modeSetting))) out.push([limitSetting, String(budget[k])]);
      if (can(modeSetting)) out.push([modeSetting, "throw"]);
    }
  }
  return out;
}

function sortingKeyHint(frame: Fr, snapshot: CatalogSnapshot): string {
  const keys: string[] = [];
  const sources = new Set(collectSources(frame.node));
  for (const tb of snapshot.tables) {
    if (sources.has(`${tb.database}.${tb.table}`) && tb.sortingKey.length) {
      keys.push(...tb.sortingKey);
    }
  }
  const uniqueKeys = [...new Set(keys)];
  const adv = frame.advise().filter((a) => a.code === "A-KEY-FILTER" || a.code === "A-KEY-WRAPPED").map((a) => a.message);
  const parts: string[] = [];
  if (uniqueKeys.length) parts.push(`Filter on leading sorting-key column(s): ${uniqueKeys.join(", ")}, or raise budget.maxScanRows for this query.`);
  else parts.push("Filter on the leading sorting-key columns, or raise budget.maxScanRows for this query.");
  if (adv.length) parts.push(adv.join(" "));
  return parts.join(" ");
}

const SERVER_BUDGET_CODES = new Set([158, 159, 307, 396]);

function enrichBudgetError(err: unknown, frame: Fr, snapshot: CatalogSnapshot, query?: CompiledQuery): never {
  if (err instanceof ChdfError && err.code === "E-SERVER") {
    if (err.verb === undefined && query) {
      const loc = mapServerErrorLocation(err.message, query);
      if (loc) attachErrorLocation(err, loc.verb, loc.path);
    }
    if (err.server && SERVER_BUDGET_CODES.has(err.server.code)) {
      throw new ChdfError("E-SERVER", err.message, {
        server: err.server,
        ...(err.verb !== undefined ? { verb: err.verb } : {}),
        ...(err.path !== undefined ? { path: err.path } : {}),
        ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
        retryable: false,
        suggestion: sortingKeyHint(frame, snapshot),
      });
    }
  }
  throw err;
}

function wrappedCompiledQuery(
  compiled: Compiled,
  prefix: string,
  suffix: string,
  settings: readonly (readonly [string, string])[],
): CompiledQuery {
  const sqlText = `${prefix}${compiled.sql}${suffix}`;
  let shifted: readonly SourceMapEntry[] | undefined;
  return {
    ...compiled,
    sql: sqlText,
    wireSql: `${sqlText} FORMAT RowBinaryWithNamesAndTypes`,
    codec: "row_binary",
    settings,
    get map(): readonly SourceMapEntry[] {
      return (shifted ??= Object.freeze(
        compiled.map.map((entry) =>
          Object.freeze({
            ...entry,
            range: Object.freeze([entry.range[0] + prefix.length, entry.range[1] + prefix.length] as const),
          }),
        ),
      ));
    },
  } as unknown as CompiledQuery;
}

function allLeafTablesKnownUnder(root: PlanNode, snapshot: CatalogSnapshot, bound: number): boolean {
  const byName = new Map(snapshot.tables.map((tb) => [`${tb.database}.${tb.table}`, tb]));
  const sources = collectSources(root);
  if (!sources.length) return false;
  for (const s of sources) {
    const tb = byName.get(s);
    if (!tb || tb.rows === undefined) return false;
    try {
      if (BigInt(tb.rows) >= BigInt(bound)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Build a frozen `Connection` over a catalog snapshot, capabilities, and transport. */
export function buildConnection(
  snapshot: CatalogSnapshot,
  capabilities: Capabilities,
  transport: Transport,
  options: {
    readonly roles?: readonly RoleOverlayInput[];
    readonly concurrency?: number;
    readonly databases?: readonly string[];
    readonly database?: string;
    readonly now?: () => string;
    readonly budget?: QueryBudget;
    readonly cache?: { readonly memoryBytes?: number; readonly persistent?: boolean; readonly identity?: string };
    readonly persistentCache?: PersistentCache;
    readonly endpoint?: string;
    readonly identity?: string;
    readonly auth?: Auth;
    readonly observe?: "explicit" | "auto";
    readonly headerTimeout?: import("../spec/contracts.ts").FixedDurationInput;
    readonly timeout?: import("../spec/contracts.ts").FixedDurationInput;
    readonly logComment?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly settings?: Readonly<Record<string, string | number | boolean>>;
    readonly onEvent?: (event: QueryEvent) => void;
    readonly traceparent?: string | (() => string | undefined);
    readonly doctorDiagnostics?: readonly DoctorDiagnostic[];
    readonly plugins?: readonly ConnectionPlugin[];
  } = {},
): Connection {
  if (options.onEvent !== undefined && typeof options.onEvent !== "function") {
    fail("E-TYPE", "connect({ onEvent }) must be a function.");
  }
  const activePlugins: readonly ConnectionPlugin[] = options.plugins ?? [];
  const makePluginCtx = (snap: CatalogSnapshot, extra?: { readonly sources?: ReadonlyMap<string, readonly Col[]>; readonly bindings?: ReadonlyMap<string, unknown>; readonly rebuildWithPlan?: (plan: PlanNode, extraBindings: Readonly<Record<string, unknown>>) => Fr }): PluginContext => ({
    snapshot: snap,
    ...(options.database !== undefined ? { database: options.database } : {}),
    capabilities,
    ...(extra ?? {}),
  }) as PluginContext;
  const onEvent = options.onEvent;
  const emitSafe = (ev: QueryEvent): void => {
    if (onEvent) emitEvent(onEvent, ev);
  };
  const baseBudget: QueryBudget = options.budget ? validateBudget(options.budget) : Object.freeze({});
  const cacheOpts = options.cache ? validateCacheOptions(options.cache) : validateCacheOptions(undefined);
  if (options.headerTimeout !== undefined) parseOptionalTimeoutMs(options.headerTimeout);
  if (options.timeout !== undefined) parseOptionalTimeoutMs(options.timeout);
  const baseHeaderTimeout = options.headerTimeout;
  const baseTimeout = options.timeout;
  const baseLogComment = validateLogComment(options.logComment, "connect({ logComment })");
  const baseHeaders = options.headers !== undefined ? validateHeaders(options.headers, "connect({ headers })") : undefined;
  const baseSettings = options.settings !== undefined ? validateUserSettings(options.settings, "connect({ settings })") : undefined;
  const traceparentHook = validateTraceparentHook(options.traceparent);
  const endpoint = options.endpoint ?? "direct";
  const isHttpTransport = !endpoint.startsWith("chdb://");
  const explicitIdentity = cacheOpts.identity ?? options.identity;
  const identity = identityOfAuth(options.auth, explicitIdentity);
  const tokenWithoutIdentity = Boolean(cacheOpts.persistent && options.auth && "token" in options.auth && explicitIdentity === undefined);
  const allowPersistent = cacheOpts.persistent && !tokenWithoutIdentity;
  const doctorDiagnostics: readonly DoctorDiagnostic[] =
    options.doctorDiagnostics ??
    (tokenWithoutIdentity
      ? [
          Object.freeze({
            capability: "Persistent cache (OPFS)",
            using: "In-memory cache only",
            reason: "Bearer { token } auth requires an explicit cache.identity to partition persistent OPFS entries across principals.",
            fix: "Set cache: { persistent: true, identity: '<principal-id>' }",
            warning:
              "Persistent OPFS cache disabled: { auth: { token } } combined with cache: { persistent: true } without cache.identity falls back to in-memory cache only.",
          }),
        ]
      : []);
  const hdrSeed = canonicalHeaders(baseHeaders);
  const opfsSeed = hdrSeed ? `${endpoint}\0${identity}\0${hdrSeed}` : `${endpoint}\0${identity}`;
  const sessionLocked = isHttpTransport && baseSettings?.["session_id"] !== undefined;
  const scheduler = new Scheduler(sessionLocked ? 1 : (options.concurrency ?? 4));
  const SCHEMA_CACHE_MAX_ENTRIES = 256;
  const SCHEMA_CACHE_TTL_MS = 5 * 60 * 1000;
  const ESTIMATE_CACHE_MAX_ENTRIES = 256;
  const ESTIMATE_CACHE_TTL_MS = 60 * 1000;
  const schemaCache = new BoundedLruTtlMap<readonly ResultColumn[]>(SCHEMA_CACHE_MAX_ENTRIES, SCHEMA_CACHE_TTL_MS);
  const estimateCache = new BoundedLruTtlMap<Estimate>(ESTIMATE_CACHE_MAX_ENTRIES, ESTIMATE_CACHE_TTL_MS);
  interface CachedArrowEntry {
    readonly bytes: Uint8Array;
    readonly wireBytes: number;
    readonly rows?: number;
    readonly queryId: string;
    readonly codec: Codec;
  }
  const resultCache = new MemoryCache<ResultTable>(cacheOpts.memoryBytes);
  const valuesCache = new MemoryCache<ValueList>(cacheOpts.memoryBytes);
  const describeCache = new MemoryCache<Profile>(cacheOpts.memoryBytes);
  const arrowCache = new MemoryCache<CachedArrowEntry>(cacheOpts.memoryBytes);
  const persistentCache =
    options.persistentCache ??
    (allowPersistent
      ? new PersistentCache(opfsSeed, cacheOpts.memoryBytes > 0 ? cacheOpts.memoryBytes : DEFAULT_MEMORY_CACHE_BYTES)
      : undefined);
  let cacheHits = 0;
  let cacheMisses = 0;
  interface CacheWriteToken {
    readonly planHash?: string;
    readonly aliases?: readonly string[];
    invalidated: boolean;
  }
  const activeCacheWrites = new Set<CacheWriteToken>();
  const beginCacheWrite = (tags?: CacheEntryTags): CacheWriteToken => {
    const tok: CacheWriteToken = {
      ...(tags?.planHash !== undefined ? { planHash: tags.planHash } : {}),
      ...(tags?.aliases ? { aliases: tags.aliases } : {}),
      invalidated: false,
    };
    activeCacheWrites.add(tok);
    return tok;
  };
  const cacheHandle: CacheHandle = Object.freeze({
    stats: takes("stats", 0, (): CacheStats =>
      Object.freeze({
        hits: cacheHits,
        misses: cacheMisses,
        entries: resultCache.size + valuesCache.size + describeCache.size + arrowCache.size,
        bytes: resultCache.totalBytes + valuesCache.totalBytes + describeCache.totalBytes + arrowCache.totalBytes,
        maxBytes: resultCache.maxBytes,
        persistentEnabled: allowPersistent,
        schemaEntries: schemaCache.size,
        estimateEntries: estimateCache.size,
      }),
    ),
    invalidate: takes("invalidate", "1 planHash alias", (rawPredicate?: unknown): number => {
      const pred = validateInvalidationFilter(rawPredicate);
      for (const tok of activeCacheWrites) {
        if (pred.planHash !== undefined && tok.planHash !== pred.planHash) continue;
        if (pred.alias !== undefined && (!tok.aliases || !tok.aliases.includes(pred.alias))) continue;
        tok.invalidated = true;
      }
      const removed =
        resultCache.invalidate(pred) +
        valuesCache.invalidate(pred) +
        describeCache.invalidate(pred) +
        arrowCache.invalidate(pred);
      estimateCache.invalidate(pred);
      schemaCache.invalidate(pred);
      if (persistentCache) void persistentCache.invalidate(pred);
      return removed;
    }),
    clear: takes("clear", 0, (): void => {
      for (const tok of activeCacheWrites) tok.invalidated = true;
      resultCache.clear();
      valuesCache.clear();
      describeCache.clear();
      arrowCache.clear();
      schemaCache.clear();
      estimateCache.clear();
      if (persistentCache) void persistentCache.clear();
    }),
  });
  const nowClock = options.now ?? (() => new Date().toISOString());
  const autoObserve = options.observe === "auto" && transport.kind !== "endpoint";
  let autoObservedCount = 0;
  let disconnected = false;
  let inlineSeq = 0;

  let activeSnapshot: CatalogSnapshot = snapshot;
  const openedTableInfos = new Map<string, TableInfo>();
  const baseCat = buildCatalog(snapshot, options.roles ? { roles: options.roles } : undefined) as Catalog;
  let activeCatalogVersion = baseCat.catalogVersion;

  const isKnownEmptyMergeTree = (source: string): boolean => {
    const tb = activeSnapshot.tables.find((t) => `${t.database}.${t.table}` === source) ?? openedTableInfos.get(source);
    if (!tb || !/MergeTree$/.test(tb.engine) || tb.rows === undefined) return false;
    try {
      return BigInt(tb.rows) === 0n;
    } catch {
      return false;
    }
  };

  const checkConnected = (): void => {
    if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
  };

  const truncatingModes = (): readonly OverflowMode[] =>
    capabilities.overflow.filter((o) => o.canTruncate).map((o) => o.mode);

  const activeCodec = (): Codec =>
    getArrowCodec() && capabilities.codec !== "row_binary" ? capabilities.codec : "row_binary";

  const mergeBudget = (execBudget?: QueryBudget): QueryBudget =>
    execBudget === undefined ? baseBudget : Object.freeze({ ...baseBudget, ...validateBudget(execBudget) });

  const canChangeSetting = (name: string): boolean => {
    const found = capabilities.settings.find((s) => s.name === name);
    if (found) return found.changeable;
    return capabilities.settings.find((s) => s.name === "readonly")?.value === "0";
  };

  const gatedUserSettings = (execSettings?: Readonly<Record<string, string | number | boolean>>): [string, string][] => {
    const reqSettings = execSettings !== undefined ? validateUserSettings(execSettings) : undefined;
    if (!baseSettings && !reqSettings) return [];
    const merged: Record<string, string> = { ...(baseSettings ?? {}), ...(reqSettings ?? {}) };
    const out: [string, string][] = [];
    for (const [k, v] of Object.entries(merged)) {
      if (canChangeSetting(k) || (isHttpTransport && HTTP_SESSION_PARAMS.has(k))) out.push([k, v]);
    }
    return out;
  };

  const resolveExecTraceparent = (execOptions?: ExecOptions): string | undefined =>
    resolveTraceparentValue(traceparentHook, execOptions?.traceparent);

  const transportExtras = (execOptions?: ExecOptions, resolvedTp?: string): TransportRequestExtras => {
    const headerTimeout = execOptions?.headerTimeout !== undefined ? (parseOptionalTimeoutMs(execOptions.headerTimeout), execOptions.headerTimeout) : baseHeaderTimeout;
    const timeout = execOptions?.timeout !== undefined ? (parseOptionalTimeoutMs(execOptions.timeout), execOptions.timeout) : baseTimeout;
    const logComment = execOptions?.logComment !== undefined ? validateLogComment(execOptions.logComment) : baseLogComment;
    const reqHeaders = execOptions?.headers !== undefined ? validateHeaders(execOptions.headers) : undefined;
    const headers = reqHeaders ? Object.freeze({ ...(baseHeaders ?? {}), ...reqHeaders }) : baseHeaders;
    const traceparent = resolvedTp !== undefined ? validateTraceparent(resolvedTp) : resolveExecTraceparent(execOptions);
    if (execOptions?.queryId !== undefined) validateQueryId(execOptions.queryId);
    const retry: boolean | RetryOptions | undefined =
      execOptions?.retry !== undefined ? (validateRetryOptions(execOptions.retry), execOptions.retry) : undefined;
    return {
      ...(headerTimeout !== undefined ? { headerTimeout } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
      ...(logComment !== undefined ? { logComment } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(traceparent !== undefined ? { traceparent } : {}),
      ...(retry !== undefined ? { retry } : {}),
    };
  };

  interface EventTrackerState {
    readonly planHash?: string;
    readonly operation: QueryOperation;
    readonly cache?: "memory" | "persistent" | "inflight" | "none";
    readonly startMs: number;
    queryId: string;
    attempt?: number;
    httpStatus?: number;
    summary?: QuerySummary;
    codec?: string;
    headersMs?: number;
    bodyMs?: number;
    decodeMs?: number;
  }

  const startTracked = (
    queryId: string,
    planHash?: string,
    operation: QueryOperation = "exec",
    cache?: "memory" | "persistent" | "inflight" | "none",
  ): EventTrackerState => {
    const startMs = Date.now();
    emitSafe({
      type: "start",
      queryId,
      operation,
      ...(cache !== undefined ? { cache } : {}),
      ...(planHash !== undefined ? { planHash } : {}),
      elapsedMs: 0,
    });
    return {
      ...(planHash !== undefined ? { planHash } : {}),
      operation,
      ...(cache !== undefined ? { cache } : {}),
      startMs,
      queryId,
    };
  };

  const attachTracker = (req: TransportRequest, tracker: EventTrackerState): void => {
    if (!onEvent) return;
    attachRequestObserver(req, {
      onAttempt: ({ queryId, attempt }) => {
        tracker.queryId = queryId;
        tracker.attempt = attempt;
        emitSafe({
          type: "attempt",
          queryId,
          operation: tracker.operation,
          ...(tracker.planHash !== undefined ? { planHash: tracker.planHash } : {}),
          attempt,
          elapsedMs: Math.max(0, Date.now() - tracker.startMs),
        });
      },
      onRetry: ({ queryId, attempt, delayMs, httpStatus, error }) => {
        tracker.queryId = queryId;
        tracker.attempt = attempt;
        if (httpStatus !== undefined) tracker.httpStatus = httpStatus;
        emitSafe({
          type: "retry",
          queryId,
          operation: tracker.operation,
          ...(tracker.planHash !== undefined ? { planHash: tracker.planHash } : {}),
          attempt,
          delayMs,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(error !== undefined ? { error } : {}),
          elapsedMs: Math.max(0, Date.now() - tracker.startMs),
        });
      },
      onHeaders: ({ queryId, attempt, httpStatus, summary, headersMs, codec }) => {
        tracker.queryId = queryId;
        tracker.attempt = attempt;
        tracker.httpStatus = httpStatus;
        if (summary) tracker.summary = summary;
        if (headersMs !== undefined) tracker.headersMs = headersMs;
        if (codec !== undefined) tracker.codec = codec;
        emitSafe({
          type: "headers",
          queryId,
          operation: tracker.operation,
          ...(tracker.planHash !== undefined ? { planHash: tracker.planHash } : {}),
          ...(codec !== undefined ? { codec } : {}),
          attempt,
          httpStatus,
          ...(headersMs !== undefined ? { headersMs } : {}),
          ...(summary ? { summary } : {}),
          elapsedMs: Math.max(0, Date.now() - tracker.startMs),
        });
      },
      onBodyTiming: ({ bodyMs }) => {
        tracker.bodyMs = bodyMs;
      },
    });
  };

  const finishTracked = (
    tracker: EventTrackerState,
    wireInfo: ReturnType<typeof responseMeta.get>,
    bytes: number,
    rows?: number,
    cacheOverride?: "memory" | "persistent" | "inflight" | "none",
  ): void => {
    if (!onEvent) return;
    const summary = wireInfo?.summary ?? tracker.summary;
    const httpStatus = wireInfo?.httpStatus ?? tracker.httpStatus;
    const attempt = wireInfo?.attempt ?? tracker.attempt;
    const queryId = wireInfo?.serverQueryId ?? tracker.queryId;
    emitSafe({
      type: "end",
      queryId,
      operation: tracker.operation,
      cache: cacheOverride ?? tracker.cache ?? "none",
      ...(tracker.codec !== undefined ? { codec: tracker.codec } : {}),
      ...(tracker.planHash !== undefined ? { planHash: tracker.planHash } : {}),
      ...(attempt !== undefined ? { attempt } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(summary ? { summary } : {}),
      ...(tracker.headersMs !== undefined ? { headersMs: tracker.headersMs } : {}),
      ...(tracker.bodyMs !== undefined ? { bodyMs: tracker.bodyMs } : {}),
      ...(tracker.decodeMs !== undefined ? { decodeMs: tracker.decodeMs } : {}),
      bytes,
      ...(rows !== undefined ? { rows } : {}),
      elapsedMs: Math.max(0, Date.now() - tracker.startMs),
    });
  };

  const failTracked = (tracker: EventTrackerState, err: unknown): unknown => {
    if (onEvent) {
      const errStatus = err instanceof ChdfError && err.httpStatus !== undefined ? err.httpStatus : tracker.httpStatus;
      emitSafe({
        type: "error",
        queryId: tracker.queryId,
        operation: tracker.operation,
        ...(tracker.cache !== undefined ? { cache: tracker.cache } : {}),
        ...(tracker.codec !== undefined ? { codec: tracker.codec } : {}),
        ...(tracker.planHash !== undefined ? { planHash: tracker.planHash } : {}),
        ...(tracker.attempt !== undefined ? { attempt: tracker.attempt } : {}),
        ...(errStatus !== undefined ? { httpStatus: errStatus } : {}),
        ...(tracker.summary ? { summary: tracker.summary } : {}),
        ...(tracker.headersMs !== undefined ? { headersMs: tracker.headersMs } : {}),
        ...(tracker.bodyMs !== undefined ? { bodyMs: tracker.bodyMs } : {}),
        ...(tracker.decodeMs !== undefined ? { decodeMs: tracker.decodeMs } : {}),
        error: err,
        elapsedMs: Math.max(0, Date.now() - tracker.startMs),
      });
    }
    return err;
  };

  const checkTrackHooks = (baseQueryId: string | undefined, planHash: string | undefined, reqExtras: TransportRequestExtras): CheckTrackHooks | undefined => {
    if (!onEvent) return undefined;
    return {
      ...(baseQueryId !== undefined ? { baseQueryId } : {}),
      ...(planHash !== undefined ? { planHash } : {}),
      reqExtras,
      startCheck: (chkQid, pHash) => {
        const chkTracker = startTracked(chkQid, pHash, "check", "none");
        return {
          prepareReq: (req) => attachTracker(req, chkTracker),
          setCodecAndDecodeMs: (codec, decodeMs) => {
            chkTracker.codec = chkTracker.codec ?? codec;
            chkTracker.decodeMs = decodeMs;
          },
          finish: (wireInfo, bytes, rows) => finishTracked(chkTracker, wireInfo, bytes, rows, "none"),
          fail: (err) => failTracked(chkTracker, err),
        };
      },
    };
  };

  const makeCacheKey = (
    compiled: Compiled,
    settings: readonly (readonly [string, string])[],
    extra = "",
    headers?: Readonly<Record<string, string>>,
  ): string => {
    const hdr = canonicalHeaders(headers);
    const key: CacheKey = {
      planHash: compiled.planHash,
      params: compiled.params as unknown as CacheKey["params"],
      endpoint,
      identity,
      catalogVersion: activeCatalogVersion,
      settings,
      compilerVersion: compiled.compilerVersion,
    };
    return serializeCacheKey(key, hdr ? `${extra}\0h:${hdr}` : extra);
  };

  const canServerReadGuard = (): boolean => {
    const rows = capabilities.settings.find((s) => s.name === "max_rows_to_read");
    const mode = capabilities.settings.find((s) => s.name === "read_overflow_mode");
    return rows?.changeable === true && (mode?.changeable === true || mode?.value === "throw");
  };

  const canonicalSettingsKey = (settings: readonly (readonly [string, string])[]): string =>
    settings.length
      ? JSON.stringify([...settings].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)))
      : "";

  /** Permit 1 extra sentinel row on internal `limit(n + 1)` probes when `n <= budget.maxResultRows`. */
  const probeRowBudget = (budget: QueryBudget, probeRows: number | undefined): QueryBudget => {
    if (budget.maxResultRows === undefined || probeRows === undefined || probeRows > budget.maxResultRows) {
      return budget;
    }
    const needed = probeRows + 1;
    return needed > budget.maxResultRows ? Object.freeze({ ...budget, maxResultRows: needed }) : budget;
  };

  async function runPreflightGuard(
    frame: Fr,
    compiled: Compiled,
    budget: QueryBudget,
    execOptions?: ExecOptions,
  ): Promise<void> {
    if (execOptions?.skipEstimate === true) return;
    const mode = budget.guardMode ?? "auto";
    const effective = mode === "auto" ? (canServerReadGuard() ? "server" : "preflight") : mode;
    if (effective !== "preflight") return;
    if (budget.maxScanRows === undefined && budget.onUnknown !== "deny" && budget.onUnknown !== "confirm") return;

    const cacheMode = validateCacheMode(execOptions?.cache);
    const reqHdrs = transportExtras(execOptions).headers;
    const estSettings = canonicalSettingsKey(mergeSettings(compiled.settings, gatedUserSettings(execOptions?.settings)));
    const estKey = `${compiled.planHash}:${JSON.stringify(compiled.params)}:${estSettings}:${canonicalHeaders(reqHdrs)}`;
    let est =
      cacheMode === "bypass" || cacheMode === false || cacheMode === "refresh"
        ? undefined
        : estimateCache.get(estKey, Date.now());
    if (!est) {
      est = await executeEstimateCompiled(frame, compiled, execOptions, true);
      if (cacheMode !== "bypass" && cacheMode !== false) {
        estimateCache.set(estKey, est, Date.now(), { planHash: compiled.planHash, aliases: extractPlanAliases(frame.node) });
      }
    }
    if (est.unknown.length > 0 && budget.onUnknown === "deny") {
      fail("E-BUDGET", `Cannot estimate scan cost for source(s): ${est.unknown.join(", ")} (budget.onUnknown = "deny").`, {
        estimate: est,
        suggestion: 'Pass { skipEstimate: true } or set budget.onUnknown to "allow".',
      });
    }
    if (est.unknown.length > 0 && budget.onUnknown === "confirm") {
      fail("E-BUDGET", `Scan estimate unavailable for source(s): ${est.unknown.join(", ")} (budget.onUnknown = "confirm").`, {
        estimate: est,
        suggestion: "Confirm execution by passing { skipEstimate: true }.",
      });
    }
    if (budget.maxScanRows !== undefined && est.rows > BigInt(budget.maxScanRows)) {
      fail("E-BUDGET", `Estimated scan of ${est.rows} rows exceeds budget.maxScanRows (${budget.maxScanRows}).`, {
        estimate: est,
        suggestion: sortingKeyHint(frame, activeSnapshot),
      });
    }
  }

  /** Shared execution path for `collect`, `head`, and `show` (L6, §9.4, §9.5, §9.6). */
  const makeMetaShared = (
    queryId: string,
    f: Fr,
    c: Compiled,
    wireInfo?: ReturnType<typeof responseMeta.get>,
    checkOverflow = true,
    capped = false,
  ): ResultMeta => {
    const badModes = checkOverflow ? truncatingModes() : [];
    return {
      queryId,
      planHash: c.planHash,
      complete: badModes.length ? "unknown" : true,
      ...(badModes.length ? { incomplete: { reason: "overflow" as const, modes: Object.freeze(badModes) } } : {}),
      order: proofOf(f).totalOrder ? "total" : "arbitrary",
      approximate: approximateColumns(f.node, f.cols, sourceColsOf(f)),
      ...(c.asOf ? { asOf: c.asOf } : {}),
      cache: "none",
      advice: capped ? adviseCapped(f, true) : f.advise(),
      ...(wireInfo?.summary ? { stats: { source: "server" as const, ...wireInfo.summary } } : {}),
      ledger: resolveLedger(c.ledger),
    };
  };

  const verifyRowCount = (response: Awaited<ReturnType<Transport["execute"]>>, numRows: number): void => {
    const wireInfo = responseMeta.get(response);
    if (wireInfo?.expectedRows !== null && wireInfo?.expectedRows !== undefined) {
      const exact = wireInfo.expectedRowsExact !== false;
      if (exact ? numRows !== wireInfo.expectedRows : numRows < wireInfo.expectedRows) {
        fail("E-STREAM-TRUNCATED", `Row count mismatch: received ${numRows} rows, server reported ${exact ? "" : "at least "}${wireInfo.expectedRows} (§9.4).`, {
          retryable: true,
        });
      }
    }
  };

  const tableWireStats = new WeakMap<object, { readonly wireBytes: number; readonly rawRows: number }>();

  const enforceDecodedRows = (numRows: number, maxResultRows?: number): void => {
    if (maxResultRows !== undefined && numRows > maxResultRows) failResultRowsBudget(numRows, maxResultRows);
  };

  const decodeVerified = (
    response: Awaited<ReturnType<Transport["execute"]>>,
    bytes: Uint8Array,
    meta: ResultMeta,
    expectedCols?: readonly ResultColumn[],
    maxResultRows?: number,
    tracker?: EventTrackerState,
  ): ResultTable => {
    if (tracker) tracker.codec = tracker.codec ?? response.codec;
    const arrow = getArrowCodec();
    const decStart = nowTimer();
    const decoded =
      response.codec !== "row_binary" && response.codec !== "json_compact" && arrow
        ? arrow.decode(bytes, meta, expectedCols)
        : decodeRowBinary(bytes, meta, expectedCols, maxResultRows);
    if (tracker) tracker.decodeMs = Math.max(0, Math.round(nowTimer() - decStart));
    verifyRowCount(response, decoded.numRows);
    enforceDecodedRows(decoded.numRows, maxResultRows);
    return decoded;
  };

  const nonNeg = (v: unknown, what: string): number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fail("E-TYPE", `${what}, got ${String(v)}.`);

  const tableNotDetached = (tbl: ResultTable): boolean =>
    !(IS_DETACHED in (tbl as unknown as Record<symbol, unknown>)) || !(tbl as unknown as TableImpl)[IS_DETACHED]();

  const tableBytes = (tbl: ResultTable): number =>
    BYTE_SIZE in (tbl as unknown as Record<symbol, unknown>) ? (tbl as unknown as TableImpl)[BYTE_SIZE]() : 512;

  const buildSettings = (
    compiled: Compiled,
    budget: QueryBudget,
    isBounded: boolean,
    frameCache?: ReturnType<typeof cacheOf>,
    framed = false,
    execSettings?: Readonly<Record<string, string | number | boolean>>,
  ): readonly (readonly [string, string])[] => {
    const user = gatedUserSettings(execSettings);
    const guard: [string, string][] = [
      ...overflowThrowSettings(capabilities, isBounded),
      ...budgetServerSettings(budget, capabilities, isBounded),
    ];
    if (frameCache?.ttl && capabilities.serverQueryCache && !user.some(([k]) => k === "use_query_cache")) {
      guard.push(["use_query_cache", "1"]);
    }
    if (framed) guard.push(["framing_output_format", "JSONEachPacketBase64"]);
    if (compiled.wireSql !== compiled.sql && canChangeSetting("output_format_json_quote_64bit_integers")) {
      guard.push(["output_format_json_quote_64bit_integers", "0"]);
    }
    return mergeSettings(mergeSettings(compiled.settings, user), guard);
  };

  const applyFramePlugins = (input: Fr): Fr => {
    if (activePlugins.length === 0) return input;
    let cur = input;
    for (const plugin of activePlugins) {
      if (!plugin.transformFrame) continue;
      const pv = pluginViewOf(cur);
      const ctx = makePluginCtx(activeSnapshot, {
        sources: pv.sources,
        bindings: pv.bindings,
        rebuildWithPlan: (plan, extra) => pv.rebuild(plan, extra),
      });
      cur = plugin.transformFrame(cur as never, ctx) as unknown as Fr;
    }
    return cur;
  };

  const prepareFrame = (input: Fr, execOptions?: ExecOptions): Fr =>
    applyFramePlugins(bindExecParams(input, execOptions));

  const applyQueryPlugins = (q: CompiledQuery): CompiledQuery => {
    if (activePlugins.length === 0) return q;
    let cur = q;
    const ctx = makePluginCtx(activeSnapshot);
    for (const plugin of activePlugins) {
      if (plugin.transformQuery) cur = plugin.transformQuery(cur, ctx);
    }
    return cur;
  };

  const applyResultPlugins = async (tbl: ResultTable): Promise<ResultTable> => {
    if (activePlugins.length === 0) return tbl;
    let cur: ResultTable = tbl;
    const ctx = makePluginCtx(activeSnapshot);
    for (const plugin of activePlugins) {
      if (plugin.transformResult) cur = (await plugin.transformResult(cur as never, ctx)) as ResultTable;
    }
    return cur;
  };

  const applyAfterQueryPlugins = (ev: { readonly queryId: string; readonly sql: string; readonly rowCount?: number; readonly elapsedMs: number }): void => {
    for (const plugin of activePlugins) {
      plugin.afterQuery?.(ev);
    }
  };

  const emitAfterQuery = (queryId: string, sql: string, rowCount: number | undefined, startMs: number): void => {
    if (activePlugins.length === 0) return;
    applyAfterQueryPlugins({
      queryId,
      sql,
      ...(rowCount !== undefined ? { rowCount } : {}),
      elapsedMs: Math.max(0, Math.round(nowTimer() - startMs)),
    });
  };

  const hasCustomRt = (rt: RType): boolean =>
    rt.kind === "h3" || Boolean(rt.brand) || Boolean(rt.item && hasCustomRt(rt.item)) || Boolean(rt.key && hasCustomRt(rt.key)) || Boolean(rt.elements?.some(hasCustomRt));

  const finalizeResultTable = async (frame: Fr, tbl: ResultTable): Promise<ResultTable> => {
    const sem = { facts: factsOf(frame), proof: proofOf(frame) };
    registerTableSemantics(tbl, sem);
    let rtypes: Map<string, RType> | undefined;
    for (const c of frame.cols) {
      if (hasCustomRt(c.rt)) (rtypes ??= new Map()).set(c.name, c.rt);
    }
    if (rtypes) registerTableRTypes(tbl, rtypes);
    const out = await applyResultPlugins(tbl);
    if (out !== tbl && !tableSemantics(out)) {
      const sameNames =
        out.columns.length === tbl.columns.length &&
        out.columns.every((c, i) => c.name === tbl.columns[i]!.name);
      if (sameNames) {
        registerTableSemantics(out, sem);
        if (rtypes) registerTableRTypes(out, rtypes);
      }
    }
    return out;
  };

  const execAndRead = async (
    queryId: string,
    query: CompiledQuery,
    small: boolean,
    frame: Fr,
    signal: AbortSignal,
    extras?: TransportRequestExtras,
    limits?: { readonly maxResultBytes?: number; readonly maxResultRows?: number },
    tracker?: EventTrackerState,
  ) => {
    const execReqQuery = applyQueryPlugins(query);
    try {
      const req: TransportRequest = { queryId, query: execReqQuery, small, signal, ...(extras ?? {}) };
      if (limits) attachRequestLimits(req, limits);
      if (tracker) attachTracker(req, tracker);
      const response = await transport.execute(req);
      if (tracker) tracker.codec = tracker.codec ?? response.codec;
      const arrow = getArrowCodec();
      const rowCounter =
        limits?.maxResultRows !== undefined && response.codec !== "row_binary" && response.codec !== "json_compact" && arrow?.createRowCounter
          ? arrow.createRowCounter()
          : undefined;
      const bytes = await readAllBatches(
        response.batches,
        limits?.maxResultBytes,
        rowCounter
          ? (chunk) => {
              const n = rowCounter.push(chunk);
              if (n > limits!.maxResultRows!) failResultRowsBudget(n, limits!.maxResultRows!);
            }
          : undefined,
      );
      return { response, bytes, query: execReqQuery };
    } catch (err) {
      enrichBudgetError(err, frame, activeSnapshot, execReqQuery);
    }
  };

  const storeCached = <T>(cache: MemoryCache<T>, frameCache: ReturnType<typeof cacheOf>, deduped: boolean, verify: unknown, key: string, value: T, size: number, nowMs: number, tags?: CacheEntryTags): void => {
    if (!frameCache?.ttl || deduped || verify) return;
    const ttlMs = Number(BigInt(frameCache.ttl.ns) / 1_000_000n);
    if (ttlMs > 0) cache.set(key, value, size, nowMs + ttlMs, tags);
  };

  const discoveryComplete = (baseMeta: ResultMeta, isBounded: boolean, incomplete: boolean, frame: Fr, wireInfo: ReturnType<typeof responseMeta.get>, discoveryRows: number): Completeness =>
    incomplete ? false : baseMeta.complete === "unknown" || (isBounded && wireInfo?.summary?.rowsRead === undefined && !allLeafTablesKnownUnder(frame.node, activeSnapshot, discoveryRows)) ? "unknown" : true;

  interface PersistedTableMeta {
    readonly codec: Codec;
    readonly queryId: string;
    readonly complete: Completeness;
    readonly incomplete?: ResultMeta["incomplete"];
    readonly order: ResultMeta["order"];
    readonly approximate: ResultMeta["approximate"];
    readonly asOf?: string;
    readonly stats?: ResultMeta["stats"];
  }

  const persistTable = async (
    cacheKey: string,
    decoded: ResultTable,
    codec: Codec,
    bytes: Uint8Array,
    frameCache: ReturnType<typeof cacheOf>,
    nowMs: number,
    tags: CacheEntryTags,
  ): Promise<void> => {
    if (!persistentCache || !frameCache?.ttl) return;
    const ttlMs = Number(BigInt(frameCache.ttl.ns) / 1_000_000n);
    if (ttlMs <= 0) return;
    await persistentCache.set(
      cacheKey,
      {
        codec,
        queryId: decoded.meta.queryId,
        complete: decoded.meta.complete,
        ...(decoded.meta.incomplete ? { incomplete: decoded.meta.incomplete } : {}),
        order: decoded.meta.order,
        approximate: decoded.meta.approximate,
        ...(decoded.meta.asOf ? { asOf: decoded.meta.asOf } : {}),
        ...(decoded.meta.stats ? { stats: decoded.meta.stats } : {}),
      } satisfies PersistedTableMeta,
      bytes,
      nowMs + ttlMs,
      tags,
    );
  };

  const readCachedTable = async (cfg: {
    readonly cacheKey: string;
    readonly nowMs: number;
    readonly budget: QueryBudget;
    readonly fetchMaxResultRows?: number;
    readonly resultMaxResultRows?: number;
    readonly maxRows?: number;
    readonly compiled: Compiled;
    readonly frame: Fr;
    readonly frameCache: ReturnType<typeof cacheOf>;
    readonly entryTags: CacheEntryTags;
    readonly expectedCols?: readonly ResultColumn[];
    readonly operation: QueryOperation;
    readonly customQueryId?: string;
    readonly trackPlanHash?: string;
  }): Promise<ResultTable | undefined> => {
    const resMaxRows = cfg.resultMaxResultRows ?? cfg.budget.maxResultRows;
    const hit = resultCache.get(cfg.cacheKey, cfg.nowMs, tableNotDetached);
    if (hit) {
      const stats = tableWireStats.get(hit);
      if (cfg.budget.maxResultBytes !== undefined && stats && stats.wireBytes > cfg.budget.maxResultBytes) {
        failResultBytesBudget(stats.wireBytes, cfg.budget.maxResultBytes);
      }
      enforceDecodedRows(stats ? stats.rawRows : hit.numRows, cfg.fetchMaxResultRows);
      enforceDecodedRows(hit.numRows, resMaxRows);
      cacheHits++;
      const restored = WITH_META in (hit as unknown as Record<symbol, unknown>)
        ? ((hit as unknown as TableImpl)[WITH_META]({ cache: "memory" }) as unknown as ResultTable)
        : hit;
      if (onEvent) {
        const tracker = startTracked(cfg.customQueryId ?? restored.meta.queryId, cfg.trackPlanHash ?? cfg.compiled.planHash, cfg.operation, "memory");
        finishTracked(tracker, undefined, stats?.wireBytes ?? 0, restored.numRows, "memory");
      }
      return restored;
    }
    if (persistentCache) {
      const persisted = await persistentCache.get<PersistedTableMeta>(cfg.cacheKey, cfg.nowMs);
      if (persisted?.meta) {
        if (cfg.budget.maxResultBytes !== undefined && persisted.payload.byteLength > cfg.budget.maxResultBytes) {
          failResultBytesBudget(persisted.payload.byteLength, cfg.budget.maxResultBytes);
        }
        try {
          const pMeta = persisted.meta;
          const meta: ResultMeta = Object.freeze({
            queryId: pMeta.queryId,
            planHash: cfg.compiled.planHash,
            complete: pMeta.complete,
            ...(pMeta.incomplete ? { incomplete: pMeta.incomplete } : {}),
            order: pMeta.order,
            approximate: pMeta.approximate,
            ...(pMeta.asOf ? { asOf: pMeta.asOf } : {}),
            cache: "persistent",
            advice: cfg.maxRows !== undefined && cfg.maxRows <= 8192 ? adviseCapped(cfg.frame, true) : cfg.frame.advise(),
            ...(pMeta.stats ? { stats: pMeta.stats } : {}),
            ledger: resolveLedger(cfg.compiled.ledger),
          });
          const arrow = getArrowCodec();
          const decStart = nowTimer();
          const rawDecoded =
            pMeta.codec !== "row_binary" && pMeta.codec !== "json_compact" && arrow
              ? arrow.decode(persisted.payload, meta, cfg.expectedCols)
              : decodeRowBinary(persisted.payload, meta, cfg.expectedCols, cfg.fetchMaxResultRows);
          const decodeMs = Math.max(0, Math.round(nowTimer() - decStart));
          enforceDecodedRows(rawDecoded.numRows, cfg.fetchMaxResultRows);
          const restored =
            cfg.maxRows !== undefined && rawDecoded.numRows > cfg.maxRows
              ? ((rawDecoded as unknown as TableImpl)[SLICE](cfg.maxRows, {
                  complete: false,
                  incomplete: Object.freeze({ reason: "limit" as const }),
                }) as unknown as ResultTable)
              : rawDecoded;
          enforceDecodedRows(restored.numRows, resMaxRows);
          cacheHits++;
          tableWireStats.set(restored, { wireBytes: persisted.payload.byteLength, rawRows: rawDecoded.numRows });
          storeCached(resultCache, cfg.frameCache, false, undefined, cfg.cacheKey, restored, tableBytes(restored), cfg.nowMs, cfg.entryTags);
          if (onEvent) {
            const tracker = startTracked(cfg.customQueryId ?? restored.meta.queryId, cfg.trackPlanHash ?? cfg.compiled.planHash, cfg.operation, "persistent");
            tracker.codec = pMeta.codec;
            tracker.decodeMs = decodeMs;
            finishTracked(tracker, undefined, persisted.payload.byteLength, restored.numRows, "persistent");
          }
          return WITH_META in (restored as unknown as Record<symbol, unknown>)
            ? ((restored as unknown as TableImpl)[WITH_META]({}) as unknown as ResultTable)
            : restored;
        } catch (err) {
          if (err instanceof ChdfError && err.code === "E-BUDGET") throw err;
          // Corrupt cached payload: fall through to live execution.
        }
      }
    }
    return undefined;
  };

  async function executeCollect(
    frame: Fr,
    execOptions: (ExecOptions & { readonly maxRows?: number }) | undefined,
    smallHint = false,
  ): Promise<ResultTable> {
    checkConnected();
    frame = prepareFrame(frame, execOptions);
    const maxRows = execOptions?.maxRows !== undefined ? nonNeg(execOptions.maxRows, "maxRows must be a non-negative integer") : undefined;
    const budget = mergeBudget(execOptions?.budget);
    const fetchBudget = probeRowBudget(budget, maxRows);
    const cacheMode = validateCacheMode(execOptions?.cache);
    const resolvedTp = resolveExecTraceparent(execOptions);
    const reqExtras = transportExtras(execOptions, resolvedTp);
    const customQueryId = validateQueryId(execOptions?.queryId);

    const codec = activeCodec();
    const nowIso = nowClock();
    const nowMs = Date.parse(nowIso);
    const compiled = compileForExec(frame, codec, nowIso);
    const probeCompiled = maxRows !== undefined ? compileForExec(frame.limit(maxRows + 1), codec, nowIso) : compiled;

    const frameCache = cacheOf(frame);
    const serverCache = cacheMode === "bypass" || cacheMode === false ? undefined : frameCache;
    const useFramed = execOptions?.onProgress !== undefined && capabilities.framedResponses;
    const effectiveSettings = buildSettings(probeCompiled, fetchBudget, false, serverCache, useFramed, execOptions?.settings);
    const cacheKey = makeCacheKey(compiled, effectiveSettings, `collect:${codec}:${maxRows ?? "all"}`, reqExtras.headers);
    const entryTags: CacheEntryTags = { planHash: compiled.planHash, aliases: extractPlanAliases(frame.node) };
    const cacheEligible = Boolean(frameCache?.ttl && !execOptions?.verify && !execOptions?.onProgress);
    const shouldReadCache = cacheEligible && cacheMode === "default";
    const shouldWriteCache = cacheEligible && (cacheMode === "default" || cacheMode === "refresh");

    if (shouldReadCache) {
      const cached = await readCachedTable({
        cacheKey,
        nowMs,
        budget,
        fetchMaxResultRows: fetchBudget.maxResultRows,
        maxRows,
        compiled,
        frame,
        frameCache,
        entryTags,
        expectedCols: expectedColumnsOf(frame),
        operation: "collect",
        customQueryId,
      });
      if (cached) return finalizeResultTable(frame, cached);
    }

    const preflightOpts: ExecOptions | undefined = execOptions || resolvedTp !== undefined
      ? { ...(execOptions ?? {}), queryId: undefined, ...(resolvedTp !== undefined ? { traceparent: resolvedTp } : {}) }
      : undefined;
    await runPreflightGuard(frame, compiled, budget, preflightOpts);

    const execQuery: CompiledQuery = { ...probeCompiled, settings: effectiveSettings } as unknown as CompiledQuery;
    const dedupKey = execOptions?.onProgress || execOptions?.verify || cacheMode !== "default" ? undefined : cacheKey;

    let persistPayload: { readonly bytes: Uint8Array; readonly codec: Codec } | undefined;

    const runOne = async (
      query: CompiledQuery,
      signal: AbortSignal,
      runCompiledChecks: boolean,
      small: boolean,
      captureRaw: boolean,
      explicitQueryId?: string,
    ): Promise<ResultTable> => {
      const queryId = explicitQueryId ?? makeQueryId();
      const tracker = startTracked(queryId, query.planHash, "collect", "none");
      const startMs = tracker.startMs;
      try {
        if (runCompiledChecks) {
          await runChecks(transport, compiled.checks, signal, checkTrackHooks(queryId, compiled.planHash, reqExtras), compiled.settings, compiled.externalTables);
        }
        const execReqQuery = applyQueryPlugins(query);
        const req: TransportRequest = { queryId, query: execReqQuery, small, signal, ...reqExtras };
        attachRequestLimits(req, fetchBudget);
        attachTracker(req, tracker);
        let response: Awaited<ReturnType<Transport["execute"]>>;
        try {
          response = await transport.execute(req);
        } catch (err) {
          enrichBudgetError(err, frame, activeSnapshot, execReqQuery);
        }
        tracker.codec = tracker.codec ?? response.codec;

        let serverProgressSeen = false;
        let progressErr: unknown;
        let hasProgressErr = false;
        const progressTask =
          execOptions?.onProgress && response.progress
            ? (async () => {
                try {
                  for await (const p of response.progress!) {
                    serverProgressSeen = true;
                    execOptions.onProgress!(p);
                  }
                } catch (err) {
                  if (!hasProgressErr) {
                    hasProgressErr = true;
                    progressErr = err;
                  }
                }
              })()
            : undefined;

        const arrow = getArrowCodec();
        const rowCounter =
          fetchBudget.maxResultRows !== undefined && response.codec !== "row_binary" && response.codec !== "json_compact" && arrow?.createRowCounter
            ? arrow.createRowCounter()
            : undefined;
        let bytes: Uint8Array;
        try {
          bytes = await readAllBatches(
            response.batches,
            fetchBudget.maxResultBytes,
            rowCounter
              ? (chunk) => {
                  const n = rowCounter.push(chunk);
                  if (n > fetchBudget.maxResultRows!) failResultRowsBudget(n, fetchBudget.maxResultRows!);
                }
              : undefined,
          );
          if (progressTask) await progressTask;
          if (hasProgressErr) throw progressErr;
        } catch (err) {
          enrichBudgetError(err, frame, activeSnapshot, query);
        }

        const wireInfo = responseMeta.get(response);
        const meta = makeMetaShared(queryId, frame, compiled, wireInfo, true, maxRows !== undefined && maxRows <= 8192);
        const decoded = decodeVerified(response, bytes, meta, expectedColumnsOf(frame), fetchBudget.maxResultRows, tracker);

        let result = decoded;
        if (maxRows !== undefined && decoded.numRows > maxRows) {
          result = (decoded as unknown as TableImpl)[SLICE](maxRows, {
            complete: false,
            incomplete: Object.freeze({ reason: "limit" as const }),
          }) as unknown as ResultTable;
        }
        enforceDecodedRows(result.numRows, budget.maxResultRows);
        tableWireStats.set(result, { wireBytes: bytes.byteLength, rawRows: decoded.numRows });

        if (captureRaw) {
          persistPayload = { bytes, codec: response.codec };
        }

        if (execOptions?.onProgress && !serverProgressSeen) {
          execOptions.onProgress(Object.freeze({
            source: "client",
            elapsedMs: Date.now() - startMs,
            rowsReceived: result.numRows,
          }));
        }
        finishTracked(tracker, wireInfo, bytes.byteLength, result.numRows, "none");
        if (activePlugins.length > 0) {
          applyAfterQueryPlugins({
            queryId: tracker.queryId,
            sql: execReqQuery.sql,
            rowCount: result.numRows,
            elapsedMs: Math.max(0, Math.round(nowTimer() - startMs)),
          });
        }
        return result;
      } catch (err) {
        try {
          enrichBudgetError(err, frame, activeSnapshot, query);
        } catch (enriched) {
          throw failTracked(tracker, enriched);
        }
      }
    };

    const shouldPersist = Boolean(persistentCache && shouldWriteCache);
    const { value: decoded, deduped, shared } = await scheduler.run(
      async (signal) => {
        const writeToken = shouldWriteCache ? beginCacheWrite(entryTags) : undefined;
        try {
          if (shouldWriteCache) cacheMisses++;
          const primary = await runOne(execQuery, signal, true, smallHint || codec === "row_binary", shouldPersist, customQueryId);
          if (execOptions?.verify === "differential") {
            const unrewrittenFrame = maxRows !== undefined ? frame.limit(maxRows + 1) : frame;
            const unrewritten = compileForExec(unrewrittenFrame, codec, nowIso, false);
            const unrewrittenQuery: CompiledQuery = { ...unrewritten, settings: buildSettings(unrewritten, fetchBudget, false, serverCache, useFramed, execOptions?.settings) } as unknown as CompiledQuery;
            const baseline = await runOne(
              unrewrittenQuery,
              signal,
              false,
              smallHint || codec === "row_binary",
              false,
              customQueryId ? `${customQueryId}-diff` : undefined,
            );
            if (!tablesEqual(primary, baseline, primary.meta.order === "total")) {
              fail("E-INTERNAL", "Differential verification failed: rewritten and unrewritten queries returned different results (L3).");
            }
          }
          if (shouldWriteCache && !writeToken?.invalidated) {
            storeCached(resultCache, frameCache, false, execOptions?.verify, cacheKey, primary, tableBytes(primary), nowMs, entryTags);
            if (shouldPersist && persistPayload) {
              await persistTable(cacheKey, primary, persistPayload.codec, persistPayload.bytes, frameCache, nowMs, entryTags);
            }
          }
          return primary;
        } finally {
          if (writeToken) activeCacheWrites.delete(writeToken);
        }
      },
      { key: dedupKey, slot: execOptions?.slot, signal: execOptions?.signal },
    );

    if (deduped) {
      if (shouldReadCache) cacheHits++;
      if (onEvent) {
        const stats = tableWireStats.get(decoded);
        const tracker = startTracked(customQueryId ?? decoded.meta.queryId, compiled.planHash, "collect", "inflight");
        finishTracked(tracker, undefined, stats?.wireBytes ?? 0, decoded.numRows, "inflight");
      }
      if (WITH_META in (decoded as unknown as Record<symbol, unknown>)) {
        return finalizeResultTable(frame, (decoded as unknown as TableImpl)[WITH_META]({ cache: "inflight" }) as unknown as ResultTable);
      }
    }
    if ((shared || shouldWriteCache) && WITH_META in (decoded as unknown as Record<symbol, unknown>)) {
      return finalizeResultTable(frame, (decoded as unknown as TableImpl)[WITH_META]({}) as unknown as ResultTable);
    }
    return finalizeResultTable(frame, decoded);
  }

  async function executeHead(
    frame: Fr,
    rawN: unknown,
    execOptions?: ExecOptions,
    defaultN = 10,
    label = "head() takes a non-negative integer",
  ): Promise<ResultTable> {
    const n = nonNeg(rawN === undefined ? defaultN : rawN, label);
    return executeCollect(frame, { ...execOptions, maxRows: n }, n <= 1000);
  }

  async function executeOne(frame: Fr, execOptions?: ExecOptions): Promise<Record<string, unknown>> {
    const table = await executeCollect(frame, { ...execOptions, maxRows: 1 }, true);
    if (table.numRows === 0) fail("E-LAW", "one() expected exactly 1 row, got 0 rows.");
    if (table.meta.incomplete?.reason === "limit" || table.numRows > 1) fail("E-LAW", "one() expected 1 row, got multiple rows.");
    return table.toObjects()[0]!;
  }

  async function executeMaybeOne(frame: Fr, execOptions?: ExecOptions): Promise<Record<string, unknown> | undefined> {
    const table = await executeCollect(frame, { ...execOptions, maxRows: 1 }, true);
    if (table.numRows === 0) return undefined;
    if (table.meta.incomplete?.reason === "limit" || table.numRows > 1) fail("E-LAW", "maybeOne() expected at most 1 row, got multiple rows.");
    return table.toObjects()[0]!;
  }

  async function executeScalar(
    frame: Fr,
    columnOrOptions: unknown,
    maybeOptions?: ExecOptions & { readonly strict?: boolean },
    tagFrame?: Fr,
    alreadyPrepared = false,
  ): Promise<unknown> {
    checkConnected();
    let column: string | undefined;
    let execOptions: (ExecOptions & { readonly strict?: boolean }) | undefined;
    if (isPlainObject(columnOrOptions)) {
      if (maybeOptions !== undefined) {
        fail("E-TYPE", "scalar() cannot take both an options object as the first argument and a second options argument.", {
          suggestion: "Pass scalar(options) for a single-column frame or scalar(column, options).",
        });
      }
      given(columnOrOptions, "scalar", ...EXEC_OPT_KEYS, "strict");
      column = undefined;
      execOptions = columnOrOptions as ExecOptions & { readonly strict?: boolean };
    } else {
      if (columnOrOptions !== undefined && typeof columnOrOptions !== "string") {
        fail("E-TYPE", `scalar() takes a column name string or an options object, not ${columnOrOptions === null ? "null" : Array.isArray(columnOrOptions) ? "array" : typeof columnOrOptions}.`);
      }
      column = columnOrOptions;
      execOptions = maybeOptions;
    }
    frame = alreadyPrepared ? bindExecParams(frame, execOptions) : prepareFrame(frame, execOptions);
    const strictMode = execOptions?.strict;
    if (strictMode !== undefined && typeof strictMode !== "boolean") {
      fail("E-TYPE", `scalar() strict option must be a boolean, not ${typeof strictMode}.`);
    }
    if (frame.cols.length > 0) {
      if (column === undefined && frame.cols.length !== 1) {
        fail("E-TYPE", `scalar() requires a single-column frame or an explicit column name (frame has ${frame.cols.length} columns).`);
      }
      if (column !== undefined && !frame.cols.some((c) => c.name === column)) {
        fail("E-NAME", `Frame has no column ${JSON.stringify(column)}.`, {
          suggestion: `Available columns: ${frame.cols.map((c) => c.name).join(", ")}.`,
        });
      }
    }
    const budget = mergeBudget(execOptions?.budget);
    const fetchBudget = strictMode ? probeRowBudget(budget, 1) : budget;
    const cacheMode = validateCacheMode(execOptions?.cache);
    const resolvedTp = resolveExecTraceparent(execOptions);
    const reqExtras = transportExtras(execOptions, resolvedTp);
    const customQueryId = validateQueryId(execOptions?.queryId);
    const nowIso = nowClock();
    const nowMs = Date.parse(nowIso);
    const compiled = compileForExec(frame.limit(strictMode ? 2 : 1), "row_binary", nowIso);
    const frameCache = cacheOf(frame);
    const serverCache = cacheMode === "bypass" || cacheMode === false ? undefined : frameCache;
    const effectiveSettings = buildSettings(compiled, fetchBudget, false, serverCache, false, execOptions?.settings);
    const cacheKey = makeCacheKey(compiled, effectiveSettings, `scalar:${strictMode ? 2 : 1}`, reqExtras.headers);
    const cacheEligible = Boolean(frameCache?.ttl && !execOptions?.verify);
    const shouldReadCache = cacheEligible && cacheMode === "default";
    const shouldWriteCache = cacheEligible && (cacheMode === "default" || cacheMode === "refresh");
    const tagTarget = tagFrame ?? frame;
    const tagPlanHash = cacheEligible ? compileForExec(tagTarget, "row_binary", nowIso).planHash : compiled.planHash;
    const entryTags: CacheEntryTags = { planHash: tagPlanHash, aliases: extractPlanAliases(tagTarget.node) };

    const extractScalar = (table: ResultTable): unknown => {
      if (column === undefined && table.columns.length !== 1) {
        fail("E-TYPE", `scalar() requires a single-column result or an explicit column name (result has ${table.columns.length} columns).`);
      }
      const target = column !== undefined ? table.col(column as never) : table.col(table.columns[0]!.name as never);
      if (strictMode) {
        if (table.numRows === 0) {
          fail("E-LAW", "scalar({ strict: true }) expected exactly 1 row, got 0 rows.", {
            suggestion: "Ensure the query produces a row, or call scalar() without { strict: true } to return null when empty.",
          });
        }
        if (table.numRows > 1) {
          fail("E-LAW", "scalar({ strict: true }) expected 1 row, got multiple rows.", {
            suggestion: "Filter to a single row, aggregate with .agg(...), call .limit(1), or call scalar() without { strict: true } to take the first row.",
          });
        }
      }
      return table.numRows === 0 ? null : target.get(0);
    };

    if (shouldReadCache) {
      const cached = await readCachedTable({
        cacheKey,
        nowMs,
        budget,
        fetchMaxResultRows: fetchBudget.maxResultRows,
        resultMaxResultRows: fetchBudget.maxResultRows,
        compiled,
        frame,
        frameCache,
        entryTags,
        expectedCols: expectedColumnsOf(frame),
        operation: "collect",
        customQueryId,
      });
      if (cached) return extractScalar(cached);
    }

    const preflightOpts: ExecOptions | undefined = execOptions || resolvedTp !== undefined
      ? { ...(execOptions ?? {}), params: undefined, queryId: undefined, ...(resolvedTp !== undefined ? { traceparent: resolvedTp } : {}) }
      : undefined;
    await runPreflightGuard(frame, compiled, budget, preflightOpts);
    const execQuery: CompiledQuery = { ...compiled, settings: effectiveSettings } as unknown as CompiledQuery;
    const dedupKey = execOptions?.verify || cacheMode !== "default" ? undefined : cacheKey;
    const shouldPersist = Boolean(persistentCache && shouldWriteCache);

    const { value: table, deduped } = await scheduler.run(
      async (signal) => {
        const writeToken = shouldWriteCache ? beginCacheWrite(entryTags) : undefined;
        const queryId = customQueryId ?? makeQueryId();
        const tracker = startTracked(queryId, compiled.planHash, "collect", "none");
        try {
          if (shouldWriteCache) cacheMisses++;
          await runChecks(transport, compiled.checks, signal, checkTrackHooks(queryId, compiled.planHash, reqExtras), compiled.settings, compiled.externalTables);
          const { response, bytes, query: ranQuery } = await execAndRead(queryId, execQuery, true, frame, signal, reqExtras, fetchBudget, tracker);
          const wireInfo = responseMeta.get(response);
          const decStart = nowTimer();
          const decoded = decodeRowBinary(bytes, makeMetaShared(queryId, frame, compiled, wireInfo, false), expectedColumnsOf(frame), fetchBudget.maxResultRows);
          tracker.decodeMs = Math.max(0, Math.round(nowTimer() - decStart));
          verifyRowCount(response, decoded.numRows);
          enforceDecodedRows(decoded.numRows, fetchBudget.maxResultRows);
          tableWireStats.set(decoded, { wireBytes: bytes.byteLength, rawRows: decoded.numRows });
          if (shouldWriteCache && !writeToken?.invalidated) {
            storeCached(resultCache, frameCache, false, execOptions?.verify, cacheKey, decoded, tableBytes(decoded), nowMs, entryTags);
            if (shouldPersist) {
              await persistTable(cacheKey, decoded, response.codec, bytes, frameCache, nowMs, entryTags);
            }
          }
          finishTracked(tracker, wireInfo, bytes.byteLength, decoded.numRows, "none");
          emitAfterQuery(tracker.queryId, ranQuery.sql, decoded.numRows, tracker.startMs);
          return decoded;
        } catch (err) {
          throw failTracked(tracker, err);
        } finally {
          if (writeToken) activeCacheWrites.delete(writeToken);
        }
      },
      { key: dedupKey, slot: execOptions?.slot, signal: execOptions?.signal },
    );

    if (deduped) {
      if (shouldReadCache) cacheHits++;
      if (onEvent) {
        const stats = tableWireStats.get(table);
        const tracker = startTracked(customQueryId ?? table.meta.queryId, compiled.planHash, "collect", "inflight");
        finishTracked(tracker, undefined, stats?.wireBytes ?? 0, table.numRows, "inflight");
      }
    }
    return extractScalar(table);
  }

  async function executeExists(frame: Fr, execOptions?: ExecOptions): Promise<boolean> {
    checkConnected();
    const bound = prepareFrame(frame, execOptions);
    const budget = mergeBudget(execOptions?.budget);
    const cacheMode = validateCacheMode(execOptions?.cache);
    const resolvedTp = resolveExecTraceparent(execOptions);
    const reqExtras = transportExtras(execOptions, resolvedTp);
    const customQueryId = validateQueryId(execOptions?.queryId);
    const nowIso = nowClock();
    const nowMs = Date.parse(nowIso);
    const compiled = compileForExec(bound, "row_binary", nowIso);
    const frameCache = cacheOf(bound);
    const serverCache = cacheMode === "bypass" || cacheMode === false ? undefined : frameCache;
    const settings = buildSettings(compiled, budget, false, serverCache, false, execOptions?.settings);
    const cacheKey = makeCacheKey(compiled, settings, "exists", reqExtras.headers);
    const entryTags: CacheEntryTags = { planHash: compiled.planHash, aliases: extractPlanAliases(bound.node) };
    const cacheEligible = Boolean(frameCache?.ttl && !execOptions?.verify);
    const shouldReadCache = cacheEligible && cacheMode === "default";
    const shouldWriteCache = cacheEligible && (cacheMode === "default" || cacheMode === "refresh");

    if (shouldReadCache) {
      const cached = await readCachedTable({
        cacheKey,
        nowMs,
        budget,
        fetchMaxResultRows: budget.maxResultRows,
        compiled,
        frame: bound,
        frameCache,
        entryTags,
        operation: "collect",
        customQueryId,
      });
      if (cached) return cached.numRows > 0;
    }

    const preflightOpts: ExecOptions | undefined = execOptions || resolvedTp !== undefined
      ? { ...(execOptions ?? {}), params: undefined, queryId: undefined, ...(resolvedTp !== undefined ? { traceparent: resolvedTp } : {}) }
      : undefined;
    await runPreflightGuard(bound, compiled, budget, preflightOpts);
    const execQuery = wrappedCompiledQuery(compiled, "SELECT 1 AS `_chdf_exists` FROM (", ") AS `_chdf_e` LIMIT 1", settings);
    const dedupKey = execOptions?.verify || cacheMode !== "default" ? undefined : cacheKey;
    const shouldPersist = Boolean(persistentCache && shouldWriteCache);

    const { value: table, deduped } = await scheduler.run(
      async (signal) => {
        const writeToken = shouldWriteCache ? beginCacheWrite(entryTags) : undefined;
        const queryId = customQueryId ?? makeQueryId();
        const tracker = startTracked(queryId, compiled.planHash, "collect", "none");
        try {
          if (shouldWriteCache) cacheMisses++;
          await runChecks(transport, compiled.checks, signal, checkTrackHooks(queryId, compiled.planHash, reqExtras), compiled.settings, compiled.externalTables);
          const { response, bytes, query: ranQuery } = await execAndRead(queryId, execQuery, true, bound, signal, reqExtras, budget, tracker);
          const wireInfo = responseMeta.get(response);
          const decStart = nowTimer();
          const decoded = decodeRowBinary(bytes, makeMetaShared(queryId, bound, compiled, wireInfo, false), undefined, budget.maxResultRows);
          tracker.decodeMs = Math.max(0, Math.round(nowTimer() - decStart));
          verifyRowCount(response, decoded.numRows);
          enforceDecodedRows(decoded.numRows, budget.maxResultRows);
          tableWireStats.set(decoded, { wireBytes: bytes.byteLength, rawRows: decoded.numRows });
          if (shouldWriteCache && !writeToken?.invalidated) {
            storeCached(resultCache, frameCache, false, execOptions?.verify, cacheKey, decoded, tableBytes(decoded), nowMs, entryTags);
            if (shouldPersist) {
              await persistTable(cacheKey, decoded, response.codec, bytes, frameCache, nowMs, entryTags);
            }
          }
          finishTracked(tracker, wireInfo, bytes.byteLength, decoded.numRows, "none");
          emitAfterQuery(tracker.queryId, ranQuery.sql, decoded.numRows, tracker.startMs);
          return decoded;
        } catch (err) {
          throw failTracked(tracker, err);
        } finally {
          if (writeToken) activeCacheWrites.delete(writeToken);
        }
      },
      { key: dedupKey, slot: execOptions?.slot, signal: execOptions?.signal },
    );

    if (deduped) {
      if (shouldReadCache) cacheHits++;
      if (onEvent) {
        const stats = tableWireStats.get(table);
        const tracker = startTracked(customQueryId ?? table.meta.queryId, compiled.planHash, "collect", "inflight");
        finishTracked(tracker, undefined, stats?.wireBytes ?? 0, table.numRows, "inflight");
      }
    }
    return table.numRows > 0;
  }

  async function executeCount(frame: Fr, execOptions?: ExecOptions): Promise<bigint> {
    checkConnected();
    const bound = prepareFrame(frame, execOptions);
    const restOpts = execOptions?.params === undefined ? execOptions : { ...execOptions, params: undefined };
    const val = await executeScalar(bound.agg({ n: countImpl() }), "n", restOpts, bound, true);
    return BigInt((val as bigint | number | null) ?? 0n);
  }

  function executeStream(inputFrame: Fr, execOptions?: ExecOptions): AsyncIterableIterator<ResultTable> {
    return (async function* (): AsyncIterableIterator<ResultTable> {
      checkConnected();
      const frame = prepareFrame(inputFrame, execOptions);
      const budget = mergeBudget(execOptions?.budget);
      const cacheMode = validateCacheMode(execOptions?.cache);
      const resolvedTp = resolveExecTraceparent(execOptions);
      const reqExtras = transportExtras(execOptions, resolvedTp);
      const customQueryId = validateQueryId(execOptions?.queryId);
      const arrow = getArrowCodec();
      const codec = activeCodec();
      const expectedCols = expectedColumnsOf(frame);
      const useFramed = execOptions?.onProgress !== undefined && capabilities.framedResponses;

      const nowIso = nowClock();
      const nowMs = Date.parse(nowIso);
      const compiled = compileForExec(frame, codec, nowIso);
      const frameCache = cacheOf(frame);
      const serverCache = cacheMode === "bypass" || cacheMode === false ? undefined : frameCache;
      const effectiveSettings = buildSettings(compiled, budget, false, serverCache, useFramed, execOptions?.settings);
      const cacheKey = makeCacheKey(compiled, effectiveSettings, `collect:${codec}:all`, reqExtras.headers);
      const entryTags: CacheEntryTags = { planHash: compiled.planHash, aliases: extractPlanAliases(frame.node) };
      const cacheEligible = Boolean(frameCache?.ttl && !execOptions?.verify && !execOptions?.onProgress);
      const shouldReadCache = cacheEligible && cacheMode === "default";
      const shouldWriteCache = cacheEligible && (cacheMode === "default" || cacheMode === "refresh");

      if (shouldReadCache) {
        const cached = await readCachedTable({
          cacheKey,
          nowMs,
          budget,
          fetchMaxResultRows: budget.maxResultRows,
          compiled,
          frame,
          frameCache,
          entryTags,
          expectedCols,
          operation: "stream",
          customQueryId,
        });
        if (cached) {
          if (cached.numRows > 0) yield await finalizeResultTable(frame, cached);
          return;
        }
      }

      const preflightOpts: ExecOptions | undefined = execOptions || resolvedTp !== undefined
        ? { ...(execOptions ?? {}), queryId: undefined, ...(resolvedTp !== undefined ? { traceparent: resolvedTp } : {}) }
        : undefined;
      await runPreflightGuard(frame, compiled, budget, preflightOpts);
      const execQuery = applyQueryPlugins({ ...compiled, settings: effectiveSettings } as unknown as CompiledQuery);
      const lease = await scheduler.acquire({ slot: execOptions?.slot, signal: execOptions?.signal });
      const writeToken = shouldWriteCache ? beginCacheWrite(entryTags) : undefined;
      const queryId = customQueryId ?? makeQueryId();
      const tracker = startTracked(queryId, compiled.planHash, "stream", "none");
      const startMs = tracker.startMs;
      let finished = false;
      let errored = false;
      try {
        if (shouldWriteCache) cacheMisses++;
        await runChecks(transport, compiled.checks, lease.signal, checkTrackHooks(queryId, compiled.planHash, reqExtras), compiled.settings, compiled.externalTables);
        const req: TransportRequest = { queryId, query: execQuery, small: codec === "row_binary", signal: lease.signal, ...reqExtras };
        attachRequestLimits(req, budget);
        attachTracker(req, tracker);
        let response: Awaited<ReturnType<Transport["execute"]>>;
        try {
          response = await transport.execute(req);
        } catch (err) {
          enrichBudgetError(err, frame, activeSnapshot, execQuery);
        }
        tracker.codec = tracker.codec ?? response.codec;
        const meta = makeMetaShared(queryId, frame, compiled, responseMeta.get(response));

        let serverProgressSeen = false;
        let progressErr: unknown;
        let hasProgressErr = false;
        const progressTask =
          execOptions?.onProgress && response.progress
            ? (async () => {
                try {
                  for await (const p of response.progress!) {
                    serverProgressSeen = true;
                    execOptions.onProgress!(p);
                  }
                } catch (err) {
                  if (!hasProgressErr) {
                    hasProgressErr = true;
                    progressErr = err;
                  }
                }
              })()
            : undefined;

        if (response.codec !== "row_binary" && response.codec !== "json_compact" && arrow?.createBatchDecoder) {
          const decoder = arrow.createBatchDecoder(meta, expectedCols);
          const maxCaptureBytes = shouldWriteCache
            ? Math.max(resultCache.maxBytes, persistentCache ? (cacheOpts.memoryBytes > 0 ? cacheOpts.memoryBytes : DEFAULT_MEMORY_CACHE_BYTES) : 0)
            : 0;
          let capturedChunks: Uint8Array[] | undefined = maxCaptureBytes > 0 ? [] : undefined;
          let rowsReceived = 0;
          let bytesReceived = 0;
          let decodeMsTotal = 0;
          try {
            for await (const chunk of response.batches) {
              if (!chunk.length) continue;
              bytesReceived += chunk.byteLength;
              if (budget.maxResultBytes !== undefined && bytesReceived > budget.maxResultBytes) {
                failResultBytesBudget(bytesReceived, budget.maxResultBytes);
              }
              if (capturedChunks) {
                if (bytesReceived <= maxCaptureBytes) capturedChunks.push(copyBytes(chunk));
                else capturedChunks = undefined;
              }
              const decStart = nowTimer();
              const batches = decoder.push(chunk);
              decodeMsTotal += nowTimer() - decStart;
              for (const batchTable of batches) {
                rowsReceived += batchTable.numRows;
                enforceDecodedRows(rowsReceived, budget.maxResultRows);
                if (!serverProgressSeen) {
                  execOptions?.onProgress?.(Object.freeze({ source: "client", elapsedMs: Date.now() - startMs, rowsReceived }));
                }
                if (batchTable.numRows > 0) yield await finalizeResultTable(frame, batchTable);
              }
            }
          } catch (err) {
            tracker.decodeMs = Math.max(0, Math.round(decodeMsTotal));
            enrichBudgetError(err, frame, activeSnapshot, execQuery);
          }
          const finStart = nowTimer();
          decoder.finish();
          decodeMsTotal += nowTimer() - finStart;
          tracker.decodeMs = Math.max(0, Math.round(decodeMsTotal));
          if (progressTask) await progressTask;
          if (hasProgressErr) throw progressErr;
          verifyRowCount(response, rowsReceived);
          if (shouldWriteCache && !writeToken?.invalidated && capturedChunks) {
            const fullBytes = concatBytes(capturedChunks);
            const fullMeta = makeMetaShared(queryId, frame, compiled, responseMeta.get(response));
            const cachedTbl = arrow.decode(fullBytes, fullMeta, expectedCols);
            tableWireStats.set(cachedTbl, { wireBytes: fullBytes.byteLength, rawRows: rowsReceived });
            storeCached(resultCache, frameCache, false, execOptions?.verify, cacheKey, cachedTbl, tableBytes(cachedTbl), nowMs, entryTags);
            await persistTable(cacheKey, cachedTbl, response.codec, fullBytes, frameCache, nowMs, entryTags);
          }
          finishTracked(tracker, responseMeta.get(response), bytesReceived, rowsReceived, "none");
          emitAfterQuery(tracker.queryId, execQuery.sql, rowsReceived, startMs);
          finished = true;
          return;
        }

        let bytes: Uint8Array;
        try {
          bytes = await readAllBatches(response.batches, budget.maxResultBytes);
          if (progressTask) await progressTask;
          if (hasProgressErr) throw progressErr;
        } catch (err) {
          enrichBudgetError(err, frame, activeSnapshot, execQuery);
        }
        const table = decodeVerified(response, bytes, meta, expectedCols, budget.maxResultRows, tracker);
        tableWireStats.set(table, { wireBytes: bytes.byteLength, rawRows: table.numRows });
        if (shouldWriteCache && !writeToken?.invalidated) {
          storeCached(resultCache, frameCache, false, execOptions?.verify, cacheKey, table, tableBytes(table), nowMs, entryTags);
          await persistTable(cacheKey, table, response.codec, bytes, frameCache, nowMs, entryTags);
        }
        if (!serverProgressSeen) {
          execOptions?.onProgress?.(Object.freeze({ source: "client", elapsedMs: Date.now() - startMs, rowsReceived: table.numRows }));
        }
        finishTracked(tracker, responseMeta.get(response), bytes.byteLength, table.numRows, "none");
        emitAfterQuery(tracker.queryId, execQuery.sql, table.numRows, startMs);
        finished = true;
        if (table.numRows > 0) yield await finalizeResultTable(frame, table);
      } catch (err) {
        errored = true;
        throw failTracked(tracker, err);
      } finally {
        if (writeToken) activeCacheWrites.delete(writeToken);
        if (!finished && !errored && onEvent) {
          const cancelErr = new ChdfError("E-ABORTED", "Stream consumer stopped early.", { retryable: false });
          emitSafe({
            type: "error",
            queryId: tracker.queryId,
            operation: tracker.operation,
            ...(tracker.cache !== undefined ? { cache: tracker.cache } : {}),
            ...(tracker.codec !== undefined ? { codec: tracker.codec } : {}),
            ...(tracker.planHash !== undefined ? { planHash: tracker.planHash } : {}),
            ...(tracker.attempt !== undefined ? { attempt: tracker.attempt } : {}),
            ...(tracker.httpStatus !== undefined ? { httpStatus: tracker.httpStatus } : {}),
            ...(tracker.summary ? { summary: tracker.summary } : {}),
            ...(tracker.headersMs !== undefined ? { headersMs: tracker.headersMs } : {}),
            ...(tracker.bodyMs !== undefined ? { bodyMs: tracker.bodyMs } : {}),
            ...(tracker.decodeMs !== undefined ? { decodeMs: tracker.decodeMs } : {}),
            error: cancelErr,
            elapsedMs: Math.max(0, Date.now() - tracker.startMs),
          });
        }
        lease.release();
      }
    })();
  }

  async function executeSchema(frame: Fr, execOptions?: ExecOptions, silent = false, alreadyPrepared = false): Promise<readonly ResultColumn[]> {
    checkConnected();
    frame = alreadyPrepared ? bindExecParams(frame, execOptions) : prepareFrame(frame, execOptions);
    const cacheMode = validateCacheMode(execOptions?.cache);
    const reqExtras = transportExtras(execOptions);
    const customQueryId = validateQueryId(execOptions?.queryId);
    const compiled = compileForExec(frame, "row_binary", nowClock());
    const extraSettings = mergeSettings(compiled.settings, gatedUserSettings(execOptions?.settings));
    const setStr = canonicalSettingsKey(extraSettings);
    const hdr = canonicalHeaders(reqExtras.headers);
    const schemaKey = `${compiled.planHash}${setStr ? `\0s:${setStr}` : ""}${hdr ? `\0h:${hdr}` : ""}`;
    const nowMsSchema = Date.now();
    const cached =
      cacheMode === "bypass" || cacheMode === false || cacheMode === "refresh"
        ? undefined
        : schemaCache.get(schemaKey, nowMsSchema);
    if (cached) {
      if (!silent && onEvent) {
        const tracker = startTracked(customQueryId ?? makeQueryId(), compiled.planHash, "schema", "memory");
        finishTracked(tracker, undefined, 0, cached.length, "memory");
      }
      return cached;
    }
    const { value } = await scheduler.run(
      async (signal) => {
        const writeTok = cacheMode !== "bypass" && cacheMode !== false ? beginCacheWrite({ planHash: compiled.planHash, aliases: extractPlanAliases(frame.node) }) : undefined;
        const queryId = customQueryId ?? makeQueryId();
        const startMs = nowTimer();
        const tracker = !silent ? startTracked(queryId, compiled.planHash, "schema", "none") : undefined;
        try {
          const { response, bytes, decoded: res, decodeMs, query: ranQuery } = await runMetadataQueryRaw(
            transport,
            `DESCRIBE (${compiled.sql})`,
            compiled.params,
            signal,
            extraSettings,
            reqExtras,
            queryId,
            tracker ? (req) => attachTracker(req, tracker) : undefined,
            undefined,
            activePlugins.length > 0 ? applyQueryPlugins : undefined,
          );
          const cols: ResultColumn[] = [];
          for (let r = 0; r < res.rows; r++) {
            const name = String(res.columns[0]!.readValue(r));
            const typeText = String(res.columns[1]!.readValue(r));
            cols.push(Object.freeze({ name, typeText, dtype: parseDtype(typeText) }));
          }
          const frozen = Object.freeze(cols);
          if (cacheMode !== "bypass" && cacheMode !== false && !writeTok?.invalidated) {
            schemaCache.set(schemaKey, frozen, Date.now(), { planHash: compiled.planHash, aliases: extractPlanAliases(frame.node) });
          }
          if (tracker) {
            tracker.codec = tracker.codec ?? response.codec;
            tracker.decodeMs = decodeMs;
            finishTracked(tracker, responseMeta.get(response), bytes.byteLength, res.rows, "none");
          }
          if (!silent) emitAfterQuery(tracker?.queryId ?? queryId, ranQuery.sql, res.rows, tracker?.startMs ?? startMs);
          return frozen;
        } catch (err) {
          if (tracker) throw failTracked(tracker, err);
          throw err;
        } finally {
          if (writeTok) activeCacheWrites.delete(writeTok);
        }
      },
      { key: cacheMode === "bypass" || cacheMode === false || cacheMode === "refresh" ? undefined : `schema:${schemaKey}`, slot: execOptions?.slot, signal: execOptions?.signal },
    );
    return value;
  }

  function withInspect<T extends object>(obj: T, format: (v: T) => string): T {
    attachInspectHooks(obj, () => format(obj));
    return Object.freeze(obj);
  }

  async function executeEstimateCompiled(frame: Fr, compiled: Compiled, execOptions?: ExecOptions, silent = false): Promise<Estimate> {
    const reqExtras = transportExtras(execOptions);
    const customQueryId = validateQueryId(execOptions?.queryId);
    const sources = collectSources(frame.node);
    const extraSettings = mergeSettings(compiled.settings, gatedUserSettings(execOptions?.settings));
    const { value } = await scheduler.run(
      async (signal) => {
        const queryId = customQueryId ?? makeQueryId();
        const startMs = nowTimer();
        const tracker = !silent ? startTracked(queryId, compiled.planHash, "estimate", "none") : undefined;
        try {
          const { response, bytes, decoded: res, decodeMs, query: ranQuery } = await runMetadataQueryRaw(
            transport,
            `EXPLAIN ESTIMATE ${compiled.sql}`,
            compiled.params,
            signal,
            extraSettings,
            reqExtras,
            queryId,
            tracker ? (req) => attachTracker(req, tracker) : undefined,
            undefined,
            activePlugins.length > 0 ? applyQueryPlugins : undefined,
          );
          let rows = 0n;
          let marks = 0n;
          let parts = 0;
          const estimated = new Set<string>();
          const hasEstimateSchema =
            res.columns.length >= 5 &&
            res.columns[0]?.info.name === "database" &&
            res.columns[1]?.info.name === "table" &&
            res.columns[2]?.info.name === "parts" &&
            res.columns[3]?.info.name === "rows" &&
            res.columns[4]?.info.name === "marks";
          if (hasEstimateSchema) {
            for (let r = 0; r < res.rows; r++) {
              estimated.add(`${String(res.columns[0]!.readValue(r))}.${String(res.columns[1]!.readValue(r))}`);
              parts += Number(res.columns[2]!.readValue(r));
              rows += BigInt(res.columns[3]!.readValue(r) as bigint | number);
              marks += BigInt(res.columns[4]!.readValue(r) as bigint | number);
            }
          }
          const unknown = Object.freeze(
            hasEstimateSchema ? sources.filter((s) => !estimated.has(s) && !isKnownEmptyMergeTree(s)) : [...sources],
          );
          const est = withInspect({ rows, marks, parts, unknown }, formatEstimate);
          if (tracker) {
            tracker.codec = tracker.codec ?? response.codec;
            tracker.decodeMs = decodeMs;
            finishTracked(tracker, responseMeta.get(response), bytes.byteLength, res.rows, "none");
          }
          if (!silent) emitAfterQuery(tracker?.queryId ?? queryId, ranQuery.sql, res.rows, tracker?.startMs ?? startMs);
          return est;
        } catch (err) {
          if (tracker) throw failTracked(tracker, err);
          throw err;
        }
      },
      { slot: execOptions?.slot, signal: execOptions?.signal },
    );
    return value;
  }

  async function executeEstimate(frame: Fr, execOptions?: ExecOptions): Promise<Estimate> {
    checkConnected();
    frame = prepareFrame(frame, execOptions);
    const compiled = compileForExec(frame, "row_binary", nowClock());
    return executeEstimateCompiled(frame, compiled, execOptions);
  }

  async function executeExplain(frame: Fr, execOptions?: ExecOptions & { readonly indexes?: boolean }): Promise<string> {
    checkConnected();
    frame = prepareFrame(frame, execOptions);
    const reqExtras = transportExtras(execOptions);
    const customQueryId = validateQueryId(execOptions?.queryId);
    const compiled = compileForExec(frame, "row_binary", nowClock());
    const indexes = execOptions?.indexes === true;
    const indexOverrides: [string, string][] = [];
    const locked: string[] = [];
    if (indexes) {
      for (const settingName of ["use_query_condition_cache", "use_skip_indexes_on_data_read"]) {
        const st = capabilities.settings.find((s) => s.name === settingName);
        if (st?.changeable) indexOverrides.push([settingName, "0"]);
        else if (st && st.value !== "0") locked.push(settingName);
      }
    }
    const extraSettings = mergeSettings(mergeSettings(compiled.settings, gatedUserSettings(execOptions?.settings)), indexOverrides);
    const { value } = await scheduler.run(
      async (signal) => {
        const queryId = customQueryId ?? makeQueryId();
        const tracker = startTracked(queryId, compiled.planHash, "explain", "none");
        try {
          const { response, bytes, decoded: res, decodeMs, query: ranQuery } = await runMetadataQueryRaw(
            transport,
            indexes ? `EXPLAIN indexes = 1 ${compiled.sql}` : `EXPLAIN ${compiled.sql}`,
            compiled.params,
            signal,
            extraSettings,
            reqExtras,
            queryId,
            (req) => attachTracker(req, tracker),
            undefined,
            activePlugins.length > 0 ? applyQueryPlugins : undefined,
          );
          const lines = Array.from({ length: res.rows }, (_, r) => String(res.columns[0]!.readValue(r)));
          const note = locked.length ? `-- Note: could not disable ${locked.join(", ")} (not changeable); index pruning output may reflect cache/skip-index state (§11.1).\n` : "";
          tracker.codec = tracker.codec ?? response.codec;
          tracker.decodeMs = decodeMs;
          finishTracked(tracker, responseMeta.get(response), bytes.byteLength, res.rows, "none");
          emitAfterQuery(tracker.queryId, ranQuery.sql, res.rows, tracker.startMs);
          return `${note}${lines.join("\n")}`;
        } catch (err) {
          throw failTracked(tracker, err);
        }
      },
      { slot: execOptions?.slot, signal: execOptions?.signal },
    );
    return value;
  }

  const optBool = (v: unknown, def: boolean, name: string): boolean =>
    v === undefined ? def : typeof v === "boolean" ? v : fail("E-TYPE", `${name} must be true or false.`);
  const optScan = (v: unknown, fn: string): "bounded" | "full" =>
    v === undefined ? "bounded" : v === "bounded" || v === "full" ? v : fail("E-TYPE", `${fn}({ scan }) must be "bounded" or "full", not ${String(v)}.`);

  const discoveryWireStats = new WeakMap<object, { readonly wireBytes: number; readonly rows: number; readonly codec: string }>();

  const runCachedDiscovery = async <T extends { readonly meta: ResultMeta }>(
    cache: MemoryCache<T>,
    frameCache: ReturnType<typeof cacheOf>,
    cacheKey: string,
    nowMs: number,
    opts: ExecOptions,
    info: { readonly operation: "values" | "describe"; readonly planHash: string; readonly tags: CacheEntryTags; readonly queryId?: string },
    work: (signal: AbortSignal) => Promise<T>,
    sizeOf: (v: T) => number,
    format: (v: T) => string,
  ): Promise<T> => {
    const cacheMode = validateCacheMode(opts.cache);
    const cacheEligible = Boolean(frameCache?.ttl && !opts.verify);
    const shouldRead = cacheEligible && cacheMode === "default";
    const shouldWrite = cacheEligible && (cacheMode === "default" || cacheMode === "refresh");
    if (shouldRead) {
      const hit = cache.get(cacheKey, nowMs);
      if (hit) {
        cacheHits++;
        const stats = discoveryWireStats.get(hit);
        const restored = withInspect({ ...hit, meta: Object.freeze({ ...hit.meta, cache: "memory" as const }) }, format);
        if (onEvent) {
          const tracker = startTracked(info.queryId ?? hit.meta.queryId, info.planHash, info.operation, "memory");
          if (stats?.codec) tracker.codec = stats.codec;
          finishTracked(tracker, undefined, stats?.wireBytes ?? 0, stats?.rows, "memory");
        }
        return restored;
      }
      if (persistentCache) {
        const persisted = await persistentCache.get<{ readonly kind: "discovery" }>(cacheKey, nowMs);
        if (persisted?.meta?.kind === "discovery") {
          try {
            const decStart = nowTimer();
            const restored = decodeTaggedJson<T>(persisted.payload);
            const decodeMs = Math.max(0, Math.round(nowTimer() - decStart));
            const tagged = withInspect({ ...restored, meta: Object.freeze({ ...restored.meta, cache: "persistent" as const }) }, format);
            cacheHits++;
            const inferredRows = "values" in restored && Array.isArray((restored as unknown as { values?: unknown[] }).values)
              ? (restored as unknown as { values: unknown[] }).values.length
              : undefined;
            discoveryWireStats.set(tagged, { wireBytes: persisted.payload.byteLength, rows: inferredRows ?? 0, codec: "row_binary" });
            storeCached(cache, frameCache, false, undefined, cacheKey, tagged, sizeOf(tagged), nowMs, info.tags);
            if (onEvent) {
              const tracker = startTracked(info.queryId ?? restored.meta.queryId, info.planHash, info.operation, "persistent");
              tracker.decodeMs = decodeMs;
              finishTracked(tracker, undefined, persisted.payload.byteLength, inferredRows, "persistent");
            }
            return tagged;
          } catch {
            // Corrupt cached discovery payload: fall through to live execution.
          }
        }
      }
    }
    const { value, deduped } = await scheduler.run(
      async (signal) => {
        const writeTok = shouldWrite ? beginCacheWrite(info.tags) : undefined;
        try {
          if (shouldWrite) cacheMisses++;
          const produced = await work(signal);
          if (shouldWrite && !writeTok?.invalidated) {
            storeCached(cache, frameCache, false, opts.verify, cacheKey, produced, sizeOf(produced), nowMs, info.tags);
            if (persistentCache && frameCache?.ttl) {
              const ttlMs = Number(BigInt(frameCache.ttl.ns) / 1_000_000n);
              if (ttlMs > 0) {
                await persistentCache.set(cacheKey, { kind: "discovery" as const }, encodeTaggedJson(produced), nowMs + ttlMs, info.tags);
              }
            }
          }
          return produced;
        } finally {
          if (writeTok) activeCacheWrites.delete(writeTok);
        }
      },
      { key: opts.verify || cacheMode !== "default" ? undefined : cacheKey, slot: opts.slot, signal: opts.signal },
    );
    if (deduped) {
      if (shouldRead) cacheHits++;
      const stats = discoveryWireStats.get(value);
      const restored = withInspect({ ...value, meta: Object.freeze({ ...value.meta, cache: "inflight" as const }) }, format);
      if (onEvent) {
        const tracker = startTracked(info.queryId ?? value.meta.queryId, info.planHash, info.operation, "inflight");
        if (stats?.codec) tracker.codec = stats.codec;
        finishTracked(tracker, undefined, stats?.wireBytes ?? 0, stats?.rows, "inflight");
      }
      return restored;
    }
    return value;
  };

  async function executeValues(frame: Fr, column: unknown, rawOptions?: ValuesOptions & ExecOptions): Promise<ValueList> {
    checkConnected();
    if (typeof column !== "string" || !column) fail("E-TYPE", `values() takes a column name string, not ${typeof column}.`);
    const opts = rawOptions ?? {};
    frame = prepareFrame(frame, opts);
    const counts = optBool(opts.counts, true, "values({ counts })");
    const order = opts.order === undefined ? (counts ? "count" : "value") : opts.order === "count" || opts.order === "value" ? opts.order : fail("E-TYPE", `values({ order }) must be "count" or "value", not ${String(opts.order)}.`);
    if (!counts && order === "count") fail("E-TYPE", 'values({ counts: false, order: "count" }) cannot order by count without counts.');
    const limit = opts.limit === undefined ? 100 : nonNeg(opts.limit, "values({ limit }) must be a non-negative integer");
    const scan = optScan(opts.scan, "values");

    const budget = mergeBudget(opts.budget);
    const cacheMode = validateCacheMode(opts.cache);
    const resolvedTp = resolveExecTraceparent(opts);
    const reqExtras = transportExtras(opts, resolvedTp);
    const customQueryId = validateQueryId(opts.queryId);
    const discoveryRows = budget.discoveryRows ?? DEFAULT_DISCOVERY_ROWS;
    const isBounded = scan === "bounded";
    const fetchBudget = isBounded ? budget : probeRowBudget(budget, limit);
    const hasWindow = opts.window !== undefined;
    const windowed = hasWindow ? frame.last(opts.window) : frame;
    const base = isBounded ? (hasWindow ? boundLimitFrame(windowed, discoveryRows) : boundFrame(frame, discoveryRows)) : windowed;

    const searchOpts = {
      ...(opts.search !== undefined ? { search: opts.search } : {}),
      ...(opts.match !== undefined ? { match: opts.match } : {}),
      ...(opts.ignoreCase !== undefined ? { ignoreCase: opts.ignoreCase } : {}),
      ...(opts.dropNull !== undefined ? { dropNull: opts.dropNull } : {}),
    };
    const field = frame.info().fields.find((f) => f.name === column);
    const labels = field?.domain.labels;
    const baseQuery = (counts ? base.valueCounts(column, { ...searchOpts, order }) : base.distinctValues(column, searchOpts)).limit(limit + 1);
    const queryFrame = labels
      ? baseQuery.assign((r: Readonly<Record<string, unknown>>) => ({
          label: dictGetImpl(labels.dictionary, labels.attribute, r["value"]!, { orNull: true }),
        }))
      : baseQuery;

    const codec = activeCodec();
    const nowIso = nowClock();
    const compiled = compileForExec(queryFrame, codec, nowIso);
    const frameCache = cacheOf(frame);
    const serverCache = cacheMode === "bypass" || cacheMode === false ? undefined : frameCache;
    const settings = buildSettings(compiled, fetchBudget, isBounded, serverCache, false, opts.settings);
    const cacheKey = makeCacheKey(compiled, settings, `values:${column}:${limit}:${counts}:${scan}${labels ? `:${labels.dictionary}.${labels.attribute}` : ""}${hasWindow ? ":w" : ""}`, reqExtras.headers);
    const execQuery: CompiledQuery = { ...compiled, settings } as unknown as CompiledQuery;
    const entryTags: CacheEntryTags = { planHash: compiled.planHash, aliases: extractPlanAliases(frame.node) };

    return runCachedDiscovery(
      valuesCache, frameCache, cacheKey, Date.parse(nowIso), opts,
      { operation: "values", planHash: compiled.planHash, tags: entryTags, ...(customQueryId ? { queryId: customQueryId } : {}) },
      async (signal) => {
        if (!isBounded) {
          await runPreflightGuard(queryFrame, compiled, budget, { ...opts, params: undefined, queryId: undefined, ...(resolvedTp !== undefined ? { traceparent: resolvedTp } : {}) });
        }
        const queryId = customQueryId ?? makeQueryId();
        const tracker = startTracked(queryId, compiled.planHash, "values", "none");
        try {
          await runChecks(transport, compiled.checks, signal, checkTrackHooks(queryId, compiled.planHash, reqExtras), compiled.settings, compiled.externalTables);
          const { response, bytes, query: ranQuery } = await execAndRead(queryId, execQuery, true, frame, signal, reqExtras, isBounded ? undefined : fetchBudget, tracker);
          const wireInfo = responseMeta.get(response);
          const baseMeta = makeMetaShared(queryId, queryFrame, compiled, wireInfo);
          const table = decodeVerified(response, bytes, baseMeta, expectedColumnsOf(queryFrame), isBounded ? undefined : fetchBudget.maxResultRows, tracker);
          const limitHit = table.numRows > limit;
          const valCol = table.col("value" as never);
          const cntCol = counts ? table.col("count" as never) : undefined;
          const lblCol = labels ? table.col("label" as never) : undefined;

          let totalSeen = 0n;
          if (cntCol) for (let r = 0; r < table.numRows; r++) totalSeen += BigInt(cntCol.get(r) as bigint | number);
          const items: ValueItem<unknown>[] = Array.from({ length: Math.min(table.numRows, limit) }, (_, r) => {
            const lbl = lblCol ? lblCol.get(r) : null;
            return Object.freeze({
              value: valCol.get(r),
              ...(lbl !== null && lbl !== undefined ? { label: String(lbl) } : {}),
              ...(cntCol ? { count: BigInt(cntCol.get(r) as bigint | number) } : {}),
            });
          });
          if (!isBounded) enforceDecodedRows(items.length, budget.maxResultRows);
          const searchParam = opts.search instanceof Placeholder ? opts.search : undefined;
          const hasActiveSearch = opts.search !== undefined && !(searchParam && !searchParam.required && !compiled.params.some((p) => p.name === searchParam.name));
          const boundHit = isBounded && ((wireInfo?.summary?.rowsRead !== undefined && wireInfo.summary.rowsRead >= BigInt(discoveryRows)) || (counts && totalSeen >= BigInt(discoveryRows)));
          const complete = discoveryComplete(baseMeta, isBounded, limitHit || boundHit || hasActiveSearch || hasWindow, frame, wireInfo, discoveryRows);
          const meta: ResultMeta = Object.freeze({ ...baseMeta, complete, ...(limitHit && !baseMeta.incomplete ? { incomplete: Object.freeze({ reason: "limit" as const }) } : {}) });
          finishTracked(tracker, wireInfo, bytes.byteLength, table.numRows, "none");
          emitAfterQuery(tracker.queryId, ranQuery.sql, table.numRows, tracker.startMs);
          const out = withInspect({ column, domain: field?.domain ?? Object.freeze({}), values: Object.freeze(items), complete, readAt: nowIso, meta }, formatValueList);
          discoveryWireStats.set(out, { wireBytes: bytes.byteLength, rows: table.numRows, codec: response.codec });
          return out;
        } catch (err) {
          throw failTracked(tracker, err);
        }
      },
      (list) => 256 + list.values.length * 64,
      formatValueList,
    );
  }

  async function executeDescribe(frame: Fr, rawOptions?: DescribeOptions<Record<string, never>> & ExecOptions): Promise<Profile> {
    checkConnected();
    const opts = rawOptions ?? {};
    frame = prepareFrame(frame, opts);
    const top = opts.top === undefined ? 5 : nonNeg(opts.top, "describe({ top }) must be a non-negative integer");
    const exact = optBool(opts.exact, false, "describe({ exact })");
    const scan = optScan(opts.scan, "describe");
    const resolvedTp = resolveExecTraceparent(opts);

    const allCols: readonly ResultColumn[] = frame.cols.length > 0
      ? frame.cols.map((c) => { const typeText = c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text; return { name: c.name, typeText, dtype: parseDtype(typeText) }; })
      : await executeSchema(frame, { ...opts, params: undefined, queryId: undefined, ...(resolvedTp !== undefined ? { traceparent: resolvedTp } : {}) }, true, true);

    let targetCols = allCols;
    if (opts.columns !== undefined) {
      if (!Array.isArray(opts.columns) || !opts.columns.length) fail("E-TYPE", "describe({ columns }) must be a non-empty array of column names.");
      const byName = new Map(allCols.map((c) => [c.name, c]));
      targetCols = opts.columns.map((name) => {
        if (typeof name !== "string") fail("E-TYPE", "describe({ columns }) entries must be strings.");
        return byName.get(name) ?? fail("E-NAME", `Frame has no column ${JSON.stringify(name)}.`, { suggestion: `Available columns: ${allCols.map((c) => c.name).join(", ")}.` });
      });
    }

    const budget = mergeBudget(opts.budget);
    const cacheMode = validateCacheMode(opts.cache);
    const reqExtras = transportExtras(opts, resolvedTp);
    const customQueryId = validateQueryId(opts.queryId);
    const discoveryRows = budget.discoveryRows ?? DEFAULT_DISCOVERY_ROWS;
    const isBounded = scan === "bounded";
    const hasWindow = opts.window !== undefined;
    const windowed = hasWindow ? frame.last(opts.window) : frame;
    const base = isBounded ? (hasWindow ? boundLimitFrame(windowed, discoveryRows) : boundFrame(frame, discoveryRows)) : windowed;

    const nowIso = nowClock();
    const compiled = compileForExec(base, "row_binary", nowIso);
    const frameCache = cacheOf(frame);
    const serverCache = cacheMode === "bypass" || cacheMode === false ? undefined : frameCache;
    const settings = buildSettings(compiled, budget, isBounded, serverCache, false, opts.settings);
    const cacheKey = makeCacheKey(compiled, settings, `describe:${targetCols.map((c) => c.name).join(",")}:${top}:${exact}:${scan}${hasWindow ? ":w" : ""}`, reqExtras.headers);
    const entryTags: CacheEntryTags = { planHash: compiled.planHash, aliases: extractPlanAliases(frame.node) };

    const loadFactor = Math.max(100, Math.min(top * 10, 10_000));
    const exprs: string[] = ["count() AS `_chdf_rows`"];
    targetCols.forEach((col, i) => {
      const ref = `_chdf_d.${quoteIdent(col.name)}`, core = unwrapDtype(col.dtype);
      exprs.push(`countIf(isNull(${ref})) AS \`_chdf_null_${i}\``);
      if (core.kind === "float") exprs.push(`countIf(isNaN(${ref})) AS \`_chdf_nan_${i}\``);
      exprs.push(`${exact ? "uniqExact" : "uniq"}(${ref}) AS \`_chdf_dist_${i}\``);
      if (isOrderable(core)) {
        const vRef = core.kind === "float" ? `if(isNaN(${ref}), NULL, ${ref})` : ref;
        exprs.push(`minOrNull(${vRef}) AS \`_chdf_min_${i}\``, `maxOrNull(${vRef}) AS \`_chdf_max_${i}\``);
      }
      if (isNumeric(core)) exprs.push(`avgOrNull(toFloat64(${ref})) AS \`_chdf_mean_${i}\``);
      if (top > 0 && core.kind !== "opaque") exprs.push(`topK(${top}, ${loadFactor}, 'counts')(${wireProjectDtype(ref, col.dtype)}) AS \`_chdf_top_${i}\``);
    });

    const execQuery = wrappedCompiledQuery(compiled, `SELECT ${exprs.join(", ")} FROM (`, ") AS _chdf_d", settings);

    return runCachedDiscovery(
      describeCache, frameCache, cacheKey, Date.parse(nowIso), opts,
      { operation: "describe", planHash: compiled.planHash, tags: entryTags, ...(customQueryId ? { queryId: customQueryId } : {}) },
      async (signal) => {
        if (!isBounded) {
          await runPreflightGuard(base, compiled, budget, { ...opts, params: undefined, queryId: undefined, ...(resolvedTp !== undefined ? { traceparent: resolvedTp } : {}) });
        }
        const queryId = customQueryId ?? makeQueryId();
        const tracker = startTracked(queryId, compiled.planHash, "describe", "none");
        try {
          await runChecks(transport, compiled.checks, signal, checkTrackHooks(queryId, compiled.planHash, reqExtras), compiled.settings, compiled.externalTables);
          const { response, bytes, query: ranQuery } = await execAndRead(queryId, execQuery, true, frame, signal, reqExtras, isBounded ? undefined : budget, tracker);
          const wireInfo = responseMeta.get(response);
          const decStart = nowTimer();
          const raw = decodeRowBinaryRaw(bytes);
          tracker.decodeMs = Math.max(0, Math.round(nowTimer() - decStart));
          verifyRowCount(response, raw.rows);
          const byCol = new Map(raw.columns.map((c) => [c.info.name, c]));
          const readCell = (name: string): unknown => {
            const c = byCol.get(name);
            return !c || raw.rows === 0 || (c.validity && (c.validity[0]! & 1) === 0) ? null : c.readValue(0);
          };
          const readCount = (name: string): bigint => BigInt((readCell(name) as bigint | number | null) ?? 0);

          const rows = readCount("_chdf_rows");
          const summaries: ColumnSummary[] = targetCols.map((col, i) => {
            const core = unwrapDtype(col.dtype);
            const nulls = readCount(`_chdf_null_${i}`);
            const nans = core.kind === "float" ? readCount(`_chdf_nan_${i}`) : undefined;
            const distCount = readCount(`_chdf_dist_${i}`);
            const minVal = isOrderable(core) ? canonicalTextValue(readCell(`_chdf_min_${i}`)) : null;
            const maxVal = isOrderable(core) ? canonicalTextValue(readCell(`_chdf_max_${i}`)) : null;
            const meanRaw = isNumeric(core) ? readCell(`_chdf_mean_${i}`) : null;
            const topItems: { readonly value: CanonicalText | null; readonly count: CanonicalText; readonly _n: bigint }[] = [];
            if (top > 0 && core.kind !== "opaque") {
              const rawTop = readCell(`_chdf_top_${i}`) as readonly (readonly [unknown, bigint | number, bigint | number])[] | null;
              if (Array.isArray(rawTop)) for (const tup of rawTop) { const cnt = BigInt(tup[1]); topItems.push({ value: canonicalTextValue(tup[0]), count: String(cnt) as CanonicalText, _n: cnt }); }
              if (nulls > 0n) topItems.push({ value: null, count: String(nulls) as CanonicalText, _n: nulls });
              topItems.sort((a, b) => (b._n !== a._n ? (b._n > a._n ? 1 : -1) : a.value === b.value ? 0 : a.value === null ? 1 : b.value === null ? -1 : a.value < b.value ? -1 : 1));
            }
            return Object.freeze({
              column: col.name, typeText: col.typeText, nulls,
              ...(nans !== undefined ? { nans } : {}),
              distinct: Object.freeze({ count: distCount, exact }),
              ...(minVal !== null ? { min: minVal } : {}),
              ...(maxVal !== null ? { max: maxVal } : {}),
              ...(meanRaw !== null ? { mean: Number(meanRaw) } : {}),
              top: Object.freeze(topItems.slice(0, top).map(({ value, count }) => Object.freeze({ value, count }))),
            });
          });

          const baseMeta = makeMetaShared(queryId, base, compiled, wireInfo);
          const boundHit = isBounded && (rows >= BigInt(discoveryRows) || (wireInfo?.summary?.rowsRead !== undefined && wireInfo.summary.rowsRead >= BigInt(discoveryRows)));
          const complete = discoveryComplete(baseMeta, isBounded, boundHit || hasWindow, frame, wireInfo, discoveryRows);
          const approx: readonly ("distinct" | "top")[] = Object.freeze([...(exact ? [] : ["distinct"] as const), ...(top > 0 ? ["top"] as const : [])]);
          finishTracked(tracker, wireInfo, bytes.byteLength, raw.rows, "none");
          emitAfterQuery(tracker.queryId, ranQuery.sql, raw.rows, tracker.startMs);
          const out = withInspect({ rows, columns: Object.freeze(summaries), complete, approximate: approx, readAt: nowIso, meta: Object.freeze({ ...baseMeta, complete }) }, formatProfile);
          discoveryWireStats.set(out, { wireBytes: bytes.byteLength, rows: raw.rows, codec: response.codec });
          return out;
        } catch (err) {
          throw failTracked(tracker, err);
        }
      },
      (profile) => 512 + profile.columns.length * 256,
      formatProfile,
    );
  }

  async function executeToArrow(frame: Fr, execOptions?: ExecOptions): Promise<Uint8Array> {
    checkConnected();
    const arrow = getArrowCodec();
    if (!arrow) notYet("Frame.toArrow()", 'Import "@chdf/chdf/arrow" to enable ArrowStream encoding and decoding.');
    const bound = prepareFrame(frame, execOptions);
    const budget = mergeBudget(execOptions?.budget);
    const cacheMode = validateCacheMode(execOptions?.cache);
    const codec = activeCodec();
    const resolvedTp = resolveExecTraceparent(execOptions);
    const reqExtras = transportExtras(execOptions, resolvedTp);
    const customQueryId = validateQueryId(execOptions?.queryId);
    const nowIso = nowClock();
    const nowMs = Date.parse(nowIso);
    const compiled = compileForExec(bound, codec, nowIso);
    const frameCache = cacheOf(bound);
    const serverCache = cacheMode === "bypass" || cacheMode === false ? undefined : frameCache;
    const effectiveSettings = buildSettings(compiled, budget, false, serverCache, false, execOptions?.settings);
    const cacheKey = makeCacheKey(compiled, effectiveSettings, `toArrow:${codec}`, reqExtras.headers);
    const entryTags: CacheEntryTags = { planHash: compiled.planHash, aliases: extractPlanAliases(bound.node) };
    const cacheEligible = Boolean(frameCache?.ttl && !execOptions?.verify);
    const shouldReadCache = cacheEligible && cacheMode === "default";
    const shouldWriteCache = cacheEligible && (cacheMode === "default" || cacheMode === "refresh");

    const countArrowRows = (buf: Uint8Array): number | undefined => {
      if (!arrow.createRowCounter) return undefined;
      return arrow.createRowCounter().push(buf);
    };

    const checkCachedArrowBudget = (entry: { readonly bytes: Uint8Array; readonly wireBytes: number; readonly rows?: number }): void => {
      if (budget.maxResultBytes !== undefined) {
        const seen = Math.max(entry.wireBytes, entry.bytes.byteLength);
        if (seen > budget.maxResultBytes) failResultBytesBudget(seen, budget.maxResultBytes);
      }
      if (budget.maxResultRows !== undefined) {
        const rows = entry.rows ?? countArrowRows(entry.bytes);
        if (rows !== undefined) enforceDecodedRows(rows, budget.maxResultRows);
      }
    };

    if (shouldReadCache) {
      const hit = arrowCache.get(cacheKey, nowMs);
      if (hit) {
        checkCachedArrowBudget(hit);
        cacheHits++;
        if (onEvent) {
          const tracker = startTracked(customQueryId ?? hit.queryId, compiled.planHash, "exec", "memory");
          tracker.codec = hit.codec;
          finishTracked(tracker, undefined, hit.wireBytes, hit.rows, "memory");
        }
        return copyBytes(hit.bytes);
      }
      if (persistentCache) {
        interface PersistedArrowMeta {
          readonly kind: "arrow";
          readonly queryId: string;
          readonly codec: Codec;
          readonly wireBytes: number;
          readonly rows?: number;
        }
        const persisted = await persistentCache.get<PersistedArrowMeta>(cacheKey, nowMs);
        if (persisted?.meta?.kind === "arrow") {
          const pMeta = persisted.meta;
          checkCachedArrowBudget({ bytes: persisted.payload, wireBytes: pMeta.wireBytes, rows: pMeta.rows });
          const bad = arrow.checkFraming(persisted.payload);
          if (!bad) {
            const entry: CachedArrowEntry = {
              bytes: copyBytes(persisted.payload),
              wireBytes: pMeta.wireBytes,
              ...(pMeta.rows !== undefined ? { rows: pMeta.rows } : {}),
              queryId: pMeta.queryId,
              codec: pMeta.codec,
            };
            cacheHits++;
            storeCached(arrowCache, frameCache, false, undefined, cacheKey, entry, entry.bytes.byteLength + 128, nowMs, entryTags);
            if (onEvent) {
              const tracker = startTracked(customQueryId ?? pMeta.queryId, compiled.planHash, "exec", "persistent");
              tracker.codec = pMeta.codec;
              finishTracked(tracker, undefined, pMeta.wireBytes, pMeta.rows, "persistent");
            }
            return copyBytes(entry.bytes);
          }
        }
      }
    }

    const preflightOpts: ExecOptions | undefined = execOptions || resolvedTp !== undefined
      ? { ...(execOptions ?? {}), params: undefined, queryId: undefined, ...(resolvedTp !== undefined ? { traceparent: resolvedTp } : {}) }
      : undefined;
    await runPreflightGuard(bound, compiled, budget, preflightOpts);
    const execQuery: CompiledQuery = { ...compiled, settings: effectiveSettings } as unknown as CompiledQuery;
    const dedupKey = execOptions?.verify || cacheMode !== "default" ? undefined : cacheKey;

    const { value: produced, deduped } = await scheduler.run(
      async (signal): Promise<CachedArrowEntry> => {
        const writeToken = shouldWriteCache ? beginCacheWrite(entryTags) : undefined;
        const queryId = customQueryId ?? makeQueryId();
        const tracker = startTracked(queryId, compiled.planHash, "exec", "none");
        try {
          if (shouldWriteCache) cacheMisses++;
          await runChecks(transport, compiled.checks, signal, checkTrackHooks(queryId, compiled.planHash, reqExtras), compiled.settings, compiled.externalTables);
          const { response, bytes, query: ranQuery } = await execAndRead(queryId, execQuery, codec === "row_binary", bound, signal, reqExtras, budget, tracker);
          const wireInfo = responseMeta.get(response);
          let entry: CachedArrowEntry;
          if (response.codec !== "row_binary" && response.codec !== "json_compact") {
            const bad = arrow.checkFraming(bytes);
            if (bad) fail("E-STREAM-TRUNCATED", bad, { retryable: true });
            const rows = wireInfo?.expectedRows ?? undefined;
            entry = {
              bytes: copyBytes(bytes),
              wireBytes: bytes.byteLength,
              ...(rows !== undefined ? { rows } : {}),
              queryId,
              codec: response.codec,
            };
            finishTracked(tracker, wireInfo, bytes.byteLength, rows, "none");
            emitAfterQuery(tracker.queryId, ranQuery.sql, rows, tracker.startMs);
          } else {
            const decStart = nowTimer();
            const tbl = decodeRowBinary(bytes, makeMetaShared(queryId, bound, compiled, wireInfo), undefined, budget.maxResultRows);
            const encodedArrow = arrow.encode(tbl);
            tracker.decodeMs = Math.max(0, Math.round(nowTimer() - decStart));
            verifyRowCount(response, tbl.numRows);
            enforceDecodedRows(tbl.numRows, budget.maxResultRows);
            entry = {
              bytes: copyBytes(encodedArrow),
              wireBytes: bytes.byteLength,
              rows: tbl.numRows,
              queryId,
              codec: response.codec,
            };
            finishTracked(tracker, wireInfo, bytes.byteLength, tbl.numRows, "none");
            emitAfterQuery(tracker.queryId, ranQuery.sql, tbl.numRows, tracker.startMs);
          }
          if (shouldWriteCache && !writeToken?.invalidated) {
            storeCached(arrowCache, frameCache, false, execOptions?.verify, cacheKey, entry, entry.bytes.byteLength + 128, nowMs, entryTags);
            if (persistentCache && frameCache?.ttl) {
              const ttlMs = Number(BigInt(frameCache.ttl.ns) / 1_000_000n);
              if (ttlMs > 0) {
                await persistentCache.set(
                  cacheKey,
                  {
                    kind: "arrow" as const,
                    queryId: entry.queryId,
                    codec: entry.codec,
                    wireBytes: entry.wireBytes,
                    ...(entry.rows !== undefined ? { rows: entry.rows } : {}),
                  },
                  entry.bytes,
                  nowMs + ttlMs,
                  entryTags,
                );
              }
            }
          }
          return entry;
        } catch (err) {
          throw failTracked(tracker, err);
        } finally {
          if (writeToken) activeCacheWrites.delete(writeToken);
        }
      },
      { key: dedupKey, slot: execOptions?.slot, signal: execOptions?.signal },
    );

    if (deduped) {
      checkCachedArrowBudget(produced);
      if (shouldReadCache) cacheHits++;
      if (onEvent) {
        const tracker = startTracked(customQueryId ?? produced.queryId, compiled.planHash, "exec", "inflight");
        tracker.codec = produced.codec;
        finishTracked(tracker, undefined, produced.wireBytes, produced.rows, "inflight");
      }
    }
    return copyBytes(produced.bytes);
  }

  const exec: FrameExecutor = {
    collect: (frame, execOptions) => executeCollect(frame, execOptions, false),

    terminal(name: string, frame: Fr, args: readonly unknown[]): unknown {
      const a0 = args[0], a1 = args[1] as ExecOptions | undefined;
      switch (name) {
        case "head": return executeHead(frame, a0, a1);
        case "show": return executeHead(frame, a0, a1, 20, "show() takes a non-negative integer").then((t) => (console.log(formatTableForShow(t)), t));
        case "one": return executeOne(frame, a0 as ExecOptions | undefined);
        case "maybeOne": return executeMaybeOne(frame, a0 as ExecOptions | undefined);
        case "scalar": return executeScalar(frame, a0, a1 as (ExecOptions & { readonly strict?: boolean }) | undefined);
        case "exists": return executeExists(frame, a0 as ExecOptions | undefined);
        case "count": return executeCount(frame, a0 as ExecOptions | undefined);
        case "stream": return executeStream(frame, a0 as ExecOptions | undefined);
        case "schema": return executeSchema(frame, a0 as ExecOptions | undefined);
        case "estimate": return executeEstimate(frame, a0 as ExecOptions | undefined);
        case "explain": return executeExplain(frame, a0 as (ExecOptions & { readonly indexes?: boolean }) | undefined);
        case "values": return executeValues(frame, a0, a1 as (ValuesOptions & ExecOptions) | undefined);
        case "describe": return executeDescribe(frame, a0 as (DescribeOptions<Record<string, never>> & ExecOptions) | undefined);
        case "toArrow": return executeToArrow(frame, a0 as ExecOptions | undefined);
        default: return notYet(`Frame.${name}()`);
      }
    },
  };
  execTransports.set(exec, transport);
  if (activePlugins.length > 0) {
    execFramePlugins.set(exec, applyFramePlugins);
    if (activePlugins.some((p) => { const cfg = getTenantRlsPluginConfig(p); return cfg !== undefined && !cfg.allowRawQuery; })) {
      execStrictRls.set(exec, true);
    }
  }

  const OBSERVE_LIMIT = 1000;

  async function observeOneTable(
    tblFrame: Table,
    tableInfo: CatalogSnapshot["tables"][number],
    opts?: ExecOptions & { readonly columns?: readonly string[] },
  ): Promise<readonly Observations[]> {
    const prepared = prepareFrame(tblFrame, opts);
    const dimNames = new Set((tblFrame.roles().roles.dimensions ?? []).map(([name]) => name));
    let targetCols = tableInfo.columns;
    if (opts?.columns !== undefined) {
      if (!Array.isArray(opts.columns) || !opts.columns.length) {
        fail("E-TYPE", "observe({ columns }) must be a non-empty array of column names.");
      }
      const byName = new Map(tableInfo.columns.map((c) => [c.name, c]));
      targetCols = opts.columns.map((name) => {
        if (typeof name !== "string") fail("E-TYPE", "observe({ columns }) entries must be strings.");
        return byName.get(name) ?? fail("E-NAME", `Table ${tableInfo.database}.${tableInfo.table} has no column ${JSON.stringify(name)}.`, { suggestion: `Available columns: ${tableInfo.columns.map((c) => c.name).join(", ")}.` });
      });
    } else {
      targetCols = tableInfo.columns.filter((col) => {
        const core = unwrapDtype(col.dtype);
        if (/^(enum|bool|array|map|tuple|json|opaque)$/.test(core.kind)) return false;
        return dimNames.has(col.name) || col.dtype.kind === "lowCardinality" || core.kind === "string" || (core.kind === "int" && core.bits <= 64);
      });
    }
    if (!targetCols.length) return [];

    const budget = mergeBudget(opts?.budget);
    const reqExtras = transportExtras(opts);
    const customQueryId = validateQueryId(opts?.queryId);
    const discoveryRows = budget.discoveryRows ?? DEFAULT_DISCOVERY_ROWS;
    const base = boundFrame(prepared, discoveryRows);
    const nowIso = nowClock();
    const compiled = compileForExec(base, "row_binary", nowIso);
    const settings = buildSettings(compiled, budget, true, undefined, false, opts?.settings);

    const exprs: string[] = ["count() AS `_chdf_rows`"];
    targetCols.forEach((col, i) => {
      const ref = `_chdf_o.${quoteIdent(col.name)}`;
      const core = unwrapDtype(col.dtype);
      exprs.push(`countIf(isNull(${ref})) AS \`_chdf_null_${i}\``);
      exprs.push(`uniq(${ref}) AS \`_chdf_dist_${i}\``);
      if (!/^(array|map|tuple|json|opaque)$/.test(core.kind)) {
        exprs.push(`groupUniqArray(${OBSERVE_LIMIT + 1})(${ref}) AS \`_chdf_vals_${i}\``);
      }
      if (isOrderable(core)) {
        const vRef = core.kind === "float" ? `if(isNaN(${ref}), NULL, ${ref})` : ref;
        exprs.push(`minOrNull(${vRef}) AS \`_chdf_min_${i}\``, `maxOrNull(${vRef}) AS \`_chdf_max_${i}\``);
      }
    });

    const execQuery = wrappedCompiledQuery(compiled, `SELECT ${exprs.join(", ")} FROM (`, ") AS _chdf_o", settings);

    const { value } = await scheduler.run(
      async (signal) => {
        const queryId = customQueryId ?? makeQueryId();
        const tracker = startTracked(queryId, compiled.planHash, "introspect", "none");
        try {
          await runChecks(transport, compiled.checks, signal, checkTrackHooks(queryId, compiled.planHash, reqExtras));
          const { response, bytes, query: ranQuery } = await execAndRead(queryId, execQuery, true, prepared, signal, reqExtras, undefined, tracker);
          const wireInfo = responseMeta.get(response);
          const decStart = nowTimer();
          const raw = decodeRowBinaryRaw(bytes);
          tracker.decodeMs = Math.max(0, Math.round(nowTimer() - decStart));
          verifyRowCount(response, raw.rows);
          const byCol = new Map(raw.columns.map((c) => [c.info.name, c]));
          const readCell = (name: string): unknown => {
            const c = byCol.get(name);
            return !c || raw.rows === 0 || (c.validity && (c.validity[0]! & 1) === 0) ? null : c.readValue(0);
          };
          const readCount = (name: string): bigint => BigInt((readCell(name) as bigint | number | null) ?? 0);
          const rows = readCount("_chdf_rows");
          const baseMeta = makeMetaShared(queryId, base, compiled, wireInfo);
          const boundHit = rows >= BigInt(discoveryRows) || (wireInfo?.summary?.rowsRead !== undefined && wireInfo.summary.rowsRead >= BigInt(discoveryRows));

          const result = targetCols.map((col, i): Observations => {
            const core = unwrapDtype(col.dtype);
            const nulls = readCount(`_chdf_null_${i}`);
            const distCount = readCount(`_chdf_dist_${i}`);
            const minVal = isOrderable(core) ? canonicalTextValue(readCell(`_chdf_min_${i}`)) : null;
            const maxVal = isOrderable(core) ? canonicalTextValue(readCell(`_chdf_max_${i}`)) : null;

            let values: readonly DomainValue[] | undefined;
            let listCut = false;
            if (!/^(array|map|tuple|json|opaque)$/.test(core.kind)) {
              const rawVals = readCell(`_chdf_vals_${i}`) as readonly unknown[] | null;
              const seen = new Set<string>();
              if (Array.isArray(rawVals)) {
                if (rawVals.length > OBSERVE_LIMIT) listCut = true;
                for (const v of rawVals) {
                  const text = canonicalTextValue(v);
                  if (text !== null) seen.add(text);
                }
              }
              const sorted = [...seen].sort().slice(0, OBSERVE_LIMIT);
              const items: DomainValue[] = sorted.map((v) => F({ value: v as CanonicalText }));
              if (nulls > 0n) items.push(F({ value: null }));
              values = F(items);
            }

            const colComplete = discoveryComplete(baseMeta, true, boundHit || listCut, prepared, wireInfo, discoveryRows);
            const range = minVal !== null || maxVal !== null
              ? F({ ...(minVal !== null ? { min: minVal } : {}), ...(maxVal !== null ? { max: maxVal } : {}) })
              : undefined;
            return F({
              database: tableInfo.database,
              table: tableInfo.table,
              column: col.name,
              observed: F({ at: nowIso, identity, complete: colComplete }),
              ...(values !== undefined ? { values } : {}),
              ...(range ? { range } : {}),
              distinct: F({ count: String(distCount) as CanonicalText, exact: false }),
              nulls: String(nulls) as CanonicalText,
            });
          });
          finishTracked(tracker, wireInfo, bytes.byteLength, raw.rows, "none");
          emitAfterQuery(tracker.queryId, ranQuery.sql, raw.rows, tracker.startMs);
          return result;
        } catch (err) {
          throw failTracked(tracker, err);
        }
      },
      { slot: opts?.slot, signal: opts?.signal },
    );
    return value;
  }

  const mergeObservations = (prev: readonly Observations[] | undefined, added: readonly Observations[]): readonly Observations[] => {
    const byKey = new Map<string, Observations>();
    for (const o of prev ?? []) byKey.set(`${o.database}\0${o.table}\0${o.column}`, o);
    for (const o of added) byKey.set(`${o.database}\0${o.table}\0${o.column}`, o);
    return F([...byKey.values()]);
  };

  // Build underlying offline Catalog and attach our executor to every table and derived frame.
  const wrapCatalog = (curSnapshot: CatalogSnapshot, cat: Catalog, roles?: readonly RoleOverlayInput[]): Connection => {
    const db = Object.create(null) as Record<string, Record<string, Table | UnopenedTable>>;
    const baseDb = cat.db as unknown as Record<string, Record<string, Table>>;
    let catSources: ReadonlyMap<string, readonly Col[]> | undefined;
    for (const dbName of Object.keys(baseDb)) {
      const tblMap = Object.create(null) as Record<string, Table | UnopenedTable>;
      const srcTbls = baseDb[dbName]!;
      for (const tblName of Object.keys(srcTbls)) {
        const tFrame = srcTbls[tblName]!;
        const sMap = catalogSources.get(tFrame.cols);
        catSources ??= sMap;
        tblMap[tblName] = new Table(tFrame.database, tFrame.table, tFrame.cols, exec);
      }
      db[dbName] = Object.freeze(tblMap);
    }
    const frozenDb = Object.freeze(db);
    const tableInfoByKey = new Map(curSnapshot.tables.map((tb) => [`${tb.database}\0${tb.table}`, tb]));
    const resolvedDicts = curSnapshot.dictionaries.length ? buildResolvedDictionaries(curSnapshot.dictionaries) : undefined;
    const openedTables = new Map<string, Table>();
    const openingTables = new Map<string, Promise<Table>>();

    const defaultDatabase = options.database;
    const conn: Record<string, unknown> = {
      db: frozenDb,
      catalogVersion: cat.catalogVersion,
      database: defaultDatabase,
      capabilities,
      cache: cacheHandle,

      table: takes("table", 2, (...args: unknown[]) => {
        let database: unknown;
        let tableName: unknown;
        if (args.length === 1 && typeof args[0] === "string") {
          const raw = args[0];
          const dot = raw.indexOf(".");
          if (dot < 0) {
            if (raw.length === 0) {
              return fail("E-NAME", `Table name ${JSON.stringify(raw)} must have "database.table" form (or pass database and table as two arguments).`, {
                suggestion: 'Pass connection.table("database.table") or connection.table("database", "table").',
              });
            }
            if (defaultDatabase === undefined) {
              return fail("E-NAME", `Table name ${JSON.stringify(raw)} is unqualified and this connection has no default database.`, {
                suggestion: 'Pass connection.table("database.table"), connection.table("database", "table"), or configure connect({ database }).',
              });
            }
            database = defaultDatabase;
            tableName = raw;
          } else if (dot === 0 || dot === raw.length - 1 || raw.indexOf(".", dot + 1) >= 0) {
            return fail("E-NAME", `Table name ${JSON.stringify(raw)} must have "database.table" form (or pass database and table as two arguments).`, {
              suggestion: 'Pass connection.table("database.table") or connection.table("database", "table").',
            });
          } else {
            database = raw.slice(0, dot);
            tableName = raw.slice(dot + 1);
          }
        } else {
          [database, tableName] = args;
        }
        const dbStr = userName(database, "A database");
        const tblStr = userName(tableName, "A table");
        const existing = dbStr in frozenDb ? frozenDb[dbStr]![tblStr] : undefined;
        if (existing) return existing;
        const cacheKey = `${dbStr}\0${tblStr}`;
        const cached = openedTables.get(cacheKey);
        if (cached) return cached;
        // Return a lazy UnopenedTable handle outside eager scope (§4.1), memoizing successful opens across repeated calls.
        return new UnopenedTable(dbStr, tblStr, () => {
          const already = openedTables.get(cacheKey);
          if (already) return Promise.resolve(already);
          let inflight = openingTables.get(cacheKey);
          if (!inflight) {
            inflight = (async () => {
              checkConnected();
              const seqOpen = sessionLocked || (options.concurrency !== undefined && options.concurrency <= 1);
              const pulled = await introspectSnapshot(transport, capabilities, [dbStr], undefined, false, seqOpen);
              const found = pulled.tables.find((tb) => tb.database === dbStr && tb.table === tblStr);
              if (!found) fail("E-NAME", `Table ${dbStr}.${tblStr} was not found on the server.`);
              openedTableInfos.set(`${found.database}.${found.table}`, found);
              let subSnap: CatalogSnapshot = curSnapshot?.dictionaries.length
                ? {
                    ...pulled,
                    dictionaries: [
                      ...new Map(
                        [...curSnapshot.dictionaries, ...pulled.dictionaries].map((d) => [`${d.database}.${d.name}`, d] as const),
                      ).values(),
                    ],
                  }
                : pulled;
              let subCat = buildCatalog(subSnap, roles ? { roles } : undefined) as Catalog;
              let opened = (subCat.db as unknown as Record<string, Record<string, Table>>)[dbStr]![tblStr]!;
              const maxTables = baseBudget.discoveryTables ?? DEFAULT_DISCOVERY_TABLES;
              if (autoObserve && autoObservedCount < maxTables) {
                autoObservedCount++;
                try {
                  const obs = await observeOneTable(new Table(opened.database, opened.table, opened.cols, exec), found);
                  if (obs.length) {
                    subSnap = { ...subSnap, observations: obs };
                    subCat = buildCatalog(subSnap, roles ? { roles } : undefined) as Catalog;
                    opened = (subCat.db as unknown as Record<string, Record<string, Table>>)[dbStr]![tblStr]!;
                  }
                } catch {
                  // §4.5: automatic observation never fails open(); leave table unobserved on error.
                }
              }
              const openedTbl = new Table(opened.database, opened.table, opened.cols, exec);
              openedTables.set(cacheKey, openedTbl);
              return openedTbl;
            })().finally(() => {
              openingTables.delete(cacheKey);
            });
            openingTables.set(cacheKey, inflight);
          }
          return inflight;
        });
      }),

      frame: takes("frame", 1, (plan: unknown) => attachFrame((cat.frame as unknown as (p: unknown) => Fr)(plan), exec, resolvedDicts)),

      annotate: takes("annotate", 1, (overlays: unknown) => {
        const nextCat = (cat.annotate as (o: unknown) => Catalog)(overlays);
        return wrapCatalog(curSnapshot, nextCat, [...(roles ?? []), ...((overlays as readonly RoleOverlayInput[]) ?? [])]);
      }),

      info: takes("info", 0, () => cat.info()),

      attach: takes("attach", 1, (frame: unknown) => {
        if (!(frame instanceof Fr)) fail("E-TYPE", "attach() takes a Frame.");
        return attachFrame(frame, exec, resolvedDicts);
      }),

      view: takes("view", 2, (rawName: unknown, rawArgs: unknown) => {
        if (typeof rawName !== "string" || !rawName) fail("E-TYPE", "view() takes a view name string.");
        if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) fail("E-TYPE", "view() takes a record of arguments.");
        const dot = rawName.indexOf(".");
        const defaultDb = options.database ?? options.databases?.[0] ?? Object.keys(frozenDb)[0] ?? "default";
        const database = userName(dot >= 0 ? rawName.slice(0, dot) : defaultDb, "A database");
        const name = userName(dot >= 0 ? rawName.slice(dot + 1) : rawName, "A view");
        const entries = Object.keys(rawArgs as Record<string, unknown>)
          .sort()
          .map((k) => {
            const pName = paramName(k);
            return Object.freeze([pName, viewArgNode(pName, (rawArgs as Record<string, unknown>)[k])] as const);
          });
        return sourceFrame({ kind: "view", database, name, args: Object.freeze(entries) }, [], new Map(), exec, resolvedDicts, catSources);
      }),

      query: takes("query", 1, (statement: unknown) => {
        if (!(statement instanceof Ex) || statement.node.kind !== "raw") {
          fail("E-TYPE", "query() takes a sql`...` fragment.", { suggestion: "Pass sql`SELECT ...`." });
        }
        return sourceFrame({ kind: "rawQuery", parts: statement.node.parts }, [], new Map(), exec, resolvedDicts);
      }),

      inline: takes("inline", 2, (rows: unknown, columns?: unknown) => {
        if (!Array.isArray(rows)) fail("E-TYPE", "inline() takes an array of row objects.");
        let colSpecs: Record<string, TypeSpecImpl>;
        if (columns === undefined) {
          colSpecs = inferInlineSpecs(rows, "inline()");
        } else {
          if (columns === null || typeof columns !== "object" || Array.isArray(columns)) fail("E-TYPE", "inline() takes a column spec record.");
          colSpecs = columns as Record<string, TypeSpecImpl>;
        }
        const colEntries = Object.entries(colSpecs);
        if (!colEntries.length) fail("E-TYPE", "inline() requires at least one column.");
        const cols: Col[] = [];
        const colPairs: (readonly [string, string])[] = [];
        for (const [colName, spec] of colEntries) {
          if (!spec || typeof spec !== "object" || !("rt" in spec)) fail("E-TYPE", `Inline column ${JSON.stringify(colName)} needs a type from t.`);
          const clean = userName(colName, "A column");
          cols.push(Object.freeze({ name: clean, rt: spec.rt }));
          colPairs.push(Object.freeze([clean, irTypeText(spec.rt)] as const));
        }
        const hexCols = new Set<string>();
        for (let ci = 0; ci < cols.length; ci++) {
          const c = cols[ci]!;
          if (c.rt.kind !== "string") continue;
          for (let idx = 0; idx < rows.length; idx++) {
            const r = rows[idx];
            let v: unknown;
            if (Array.isArray(r)) {
              v = r[ci];
            } else if (r !== null && typeof r === "object" && Object.hasOwn(r, c.name)) {
              v = (r as Record<string, unknown>)[c.name];
            }
            if (v instanceof Uint8Array && v.byteLength > 0 && !isValidUtf8(v)) {
              hexCols.add(c.name);
              break;
            }
          }
        }
        const inlineCols: InlineColSpec[] = cols.map((c) =>
          Object.freeze(hexCols.has(c.name) ? { name: c.name, rt: c.rt, isHex: true } : { name: c.name, rt: c.rt }),
        );
        const canonRows = canonicalizeInlineRows(rows, inlineCols, "inline()");
        markPrecanonicalizedInline(canonRows as readonly Canonical[]);
        const pName = `inline_${inlineSeq++}`;
        const inlineNode: PlanNode = Object.freeze({ kind: "inline", param: pName, columns: Object.freeze(colPairs) });
        if (hexCols.size > 0) registerInlineHexCols(inlineNode, hexCols);
        return sourceFrame(
          inlineNode,
          cols,
          new Map([[pName, canonRows]]),
          exec,
          resolvedDicts,
        );
      }),

      insert: takes("insert", "3 batchRows columns asyncInsert waitForAsyncInsert format validate aliases onInvalidRow deadLetter checks enforceChecks signal queryId settings headers headerTimeout timeout logComment traceparent", async (
        rawTarget: unknown,
        data: unknown,
        rawOptions?: unknown,
      ): Promise<InsertResult> => {
        checkConnected();
        let opts = (rawOptions === undefined ? {} : given(rawOptions, "insert", "batchRows", "columns", "asyncInsert", "waitForAsyncInsert", "format", "validate", "aliases", "onInvalidRow", "deadLetter", "checks", "enforceChecks", "signal", "queryId", "settings", "headers", "headerTimeout", "timeout", "logComment", "traceparent")) as InsertOptions;
        const writer = transportWriters.get(transport) ?? getDirectWriter(transport);
        if (!writer) {
          return fail("E-CAPABILITY", "This transport does not support Connection.insert().", {
            suggestion: "Use connect({ url }) or connectLocal() for writes.",
          });
        }
        const batchRows = opts.batchRows ?? 10_000;
        if (!Number.isInteger(batchRows) || batchRows < 1) {
          fail("E-TYPE", "insert({ batchRows }) must be a positive integer.");
        }
        if (opts.format !== undefined && opts.format !== "arrow" && opts.format !== "json") {
          fail("E-TYPE", 'insert({ format }) must be "arrow" or "json".');
        }
        if (opts.validate !== undefined && opts.validate !== "strict" && opts.validate !== "lax") {
          fail("E-TYPE", 'insert({ validate }) must be "strict" or "lax".');
        }
        if (opts.onInvalidRow !== undefined && opts.onInvalidRow !== "throw" && opts.onInvalidRow !== "skip" && opts.onInvalidRow !== "quarantine") {
          fail("E-TYPE", 'insert({ onInvalidRow }) must be "throw", "skip", or "quarantine".');
        }
        if (opts.deadLetter !== undefined && opts.onInvalidRow !== "quarantine") {
          fail("E-TYPE", 'insert({ deadLetter }) requires onInvalidRow: "quarantine".');
        }
        if (opts.enforceChecks !== undefined && typeof opts.enforceChecks !== "boolean") {
          fail("E-TYPE", "insert({ enforceChecks }) must be a boolean.");
        }
        if (opts.asyncInsert !== undefined && typeof opts.asyncInsert !== "boolean") {
          fail("E-TYPE", "insert({ asyncInsert }) must be a boolean.");
        }
        if (opts.waitForAsyncInsert !== undefined && typeof opts.waitForAsyncInsert !== "boolean") {
          fail("E-TYPE", "insert({ waitForAsyncInsert }) must be a boolean.");
        }
        const reqQueryId = validateQueryId(opts.queryId);
        const reqSettings: Record<string, string> = opts.settings ? { ...validateUserSettings(opts.settings, "insert({ settings })") } : {};
        if (opts.asyncInsert !== undefined) reqSettings["async_insert"] = opts.asyncInsert ? "1" : "0";
        if (opts.waitForAsyncInsert !== undefined) reqSettings["wait_for_async_insert"] = opts.waitForAsyncInsert ? "1" : "0";
        const customHeaders = opts.headers !== undefined ? validateHeaders(opts.headers, "insert({ headers })") : undefined;
        const reqLogComment = validateLogComment(opts.logComment, "insert({ logComment })");
        const reqTraceparent = opts.traceparent !== undefined ? validateTraceparent(opts.traceparent) : undefined;
        if (opts.headerTimeout !== undefined) parseOptionalTimeoutMs(opts.headerTimeout);
        if (opts.timeout !== undefined) parseOptionalTimeoutMs(opts.timeout);

        const lookupSnapshotInfo = (db: string | undefined, tbl: string): TableInfo | undefined => {
          const fq = db !== undefined ? `${db}.${tbl}` : undefined;
          return (fq ? activeSnapshot.tables.find((tb) => `${tb.database}.${tb.table}` === fq) ?? openedTableInfos.get(fq) : undefined)
            ?? (db === undefined ? activeSnapshot.tables.find((tb) => tb.table === tbl) : undefined);
        };
        const lookupSnapshotCols = (db: string | undefined, tbl: string): readonly TargetSchemaCol[] | undefined => {
          const info = lookupSnapshotInfo(db, tbl);
          return info ? columnInfosToSchema(info.columns) : undefined;
        };
        const lookupSnapshotConstraints = (db: string | undefined, tbl: string): readonly InsertCheckRule[] | undefined => {
          const info = lookupSnapshotInfo(db, tbl);
          const list = info?.constraints?.filter((c) => c.kind === "check");
          return list?.length ? list : undefined;
        };

        let target: ResolvedInsertTarget = resolveInsertTarget(rawTarget, defaultDatabase, lookupSnapshotCols, lookupSnapshotConstraints);
        const verifiedTargetDb =
          target.database ??
          activeSnapshot.tables.find((tb) => tb.table === target.table)?.database ??
          defaultDatabase ??
          "";
        const verifiedTargetSources: ReadonlyMap<string, readonly Col[]> | undefined =
          target.schemaCols !== undefined
            ? new Map<string, readonly Col[]>([
                [sourceKey(verifiedTargetDb, target.table), target.schemaCols as unknown as readonly Col[]],
                [`${verifiedTargetDb}\0${target.table}`, target.schemaCols as unknown as readonly Col[]],
              ])
            : undefined;
        if (!target.schemaCols) {
          // Table created after connect(): fetch live column definitions once so E-NAME/nullability/Enum checks always hold.
          const desc = await runMetadataQuery(transport, `DESCRIBE TABLE ${target.sqlName}`, [], opts.signal);
          const cols: TargetSchemaCol[] = [];
          for (let r = 0; r < desc.rows; r++) {
            const name = String(desc.columns[0]!.readValue(r));
            const typeTextStr = String(desc.columns[1]!.readValue(r));
            const defType = desc.columns.length > 2 ? desc.columns[2]!.readValue(r) : "";
            const hasDefault = typeof defType === "string" && defType.length > 0;
            cols.push(Object.freeze({ name, typeText: typeTextStr, dtype: parseDtype(typeTextStr), ...(hasDefault ? { hasDefault: true } : {}) }));
          }
          target = { ...target, schemaCols: cols };
        }

        const arrowCodec = getArrowCodec();
        const chosenFormat: "arrow" | "json" =
          opts.format === "json"
            ? "json"
            : opts.format === "arrow"
              ? (arrowCodec && writer.preferredInsertFormat === "arrow"
                  ? "arrow"
                  : writer.preferredInsertFormat === "json"
                    ? "json"
                    : fail("E-CAPABILITY", 'ArrowStream insert requested but "@chdf/chdf/arrow" codec is not registered.'))
              : arrowCodec && writer.preferredInsertFormat === "arrow"
                ? "arrow"
                : "json";
        const wireFormat: "ArrowStream" | "JSONEachRow" = chosenFormat === "arrow" ? "ArrowStream" : "JSONEachRow";
        const writeMetaBase = {
          ...(Object.keys(reqSettings).length ? { settings: reqSettings } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(opts.headerTimeout !== undefined ? { headerTimeout: opts.headerTimeout } : {}),
          ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
          ...(reqLogComment !== undefined ? { logComment: reqLogComment } : {}),
          ...(customHeaders ? { headers: customHeaders } : {}),
          ...(reqTraceparent !== undefined ? { traceparent: reqTraceparent } : {}),
        };

        let rowsWritten = 0n;
        let bytesSent = 0n;
        let batches = 0;
        let rowsSkipped = 0n;
        let rowsQuarantined = 0n;
        const quarantinedAll: QuarantinedRow[] = [];
        const errorsAll: InsertCellError[] = [];
        const queryIds: string[] = [];
        let rowOffset = 0;

        const nextBatchQueryId = (): string => {
          if (!reqQueryId) return makeQueryId();
          return batches === 0 ? reqQueryId : `${reqQueryId}-b${batches + 1}`;
        };

        const sendPayload = async (columns: readonly string[], body: Uint8Array, rowCount: number, formatUsed: "ArrowStream" | "JSONEachRow"): Promise<void> => {
          const qid = nextBatchQueryId();
          const insertSql = buildInsertSql(target.sqlName, columns, formatUsed);
          const tracker = startTracked(qid, undefined, "insert", "none");
          try {
            const resp = await writer.insert({
              queryId: qid,
              insertSql,
              format: formatUsed,
              body,
              rowCount,
              ...writeMetaBase,
            });
            rowsWritten += resp.rowsWritten;
            bytesSent += BigInt(body.byteLength);
            batches += 1;
            queryIds.push(resp.queryId);
            tracker.queryId = resp.queryId;
            tracker.codec = formatUsed === "ArrowStream" ? "arrow_uncompressed" : "json_each_row";
            if (resp.httpStatus !== undefined) tracker.httpStatus = resp.httpStatus;
            finishTracked(tracker, undefined, body.byteLength, Number(resp.rowsWritten), "none");
          } catch (err) {
            throw failTracked(tracker, err);
          }
        };

        const sendDeadLetter = async (batchQuarantined: readonly QuarantinedRow[]): Promise<void> => {
          if (batchQuarantined.length === 0 || !opts.deadLetter) return;
          if (opts.deadLetter.handler) {
            await opts.deadLetter.handler(batchQuarantined);
          }
          if (opts.deadLetter.table !== undefined) {
            const dlqTarget = resolveInsertTarget(opts.deadLetter.table, defaultDatabase, lookupSnapshotCols);
            const dlqBody = buildDeadLetterJsonEachRow(target.label, batchQuarantined);
            const dlqSql = buildInsertSql(dlqTarget.sqlName, ["source_table", "row_index", "raw_row", "errors"], "JSONEachRow");
            await writer.insert({
              queryId: makeQueryId(),
              insertSql: dlqSql,
              format: "JSONEachRow",
              body: dlqBody,
              rowCount: batchQuarantined.length,
              ...writeMetaBase,
            });
            cacheHandle.invalidate({ alias: dlqTarget.label });
          }
        };

        const insertPlugins = activePlugins.filter((p) => Boolean(p.transformInsert));
        const hasInsertPlugins = insertPlugins.length > 0;
        const orderedInsertPlugins = hasInsertPlugins
          ? [
              ...insertPlugins.filter((p) => !getTenantRlsPluginConfig(p)).reverse(),
              ...insertPlugins.filter((p) => Boolean(getTenantRlsPluginConfig(p))).reverse(),
            ]
          : [];

        const sendRows = async (rows: readonly unknown[]): Promise<void> => {
          if (rows.length === 0) return;
          for (let start = 0; start < rows.length; start += batchRows) {
            const end = Math.min(rows.length, start + batchRows);
            let slice: readonly unknown[] = start === 0 && end === rows.length ? rows : rows.slice(start, end);
            let batchOpts: InsertOptions = opts;
            if (orderedInsertPlugins.length > 0) {
              const pCtx = makePluginCtx(activeSnapshot, verifiedTargetSources ? { sources: verifiedTargetSources } : undefined);
              for (const plugin of orderedInsertPlugins) {
                const res = plugin.transformInsert!(target.label, slice as readonly Record<string, unknown>[], batchOpts, pCtx);
                slice = res.rows;
                if (res.options) batchOpts = res.options;
              }
            }
            const packed = validateAndPackRowsWithOptions(slice, target, {
              explicitColumns: batchOpts.columns,
              validate: batchOpts.validate,
              aliases: batchOpts.aliases,
              onInvalidRow: batchOpts.onInvalidRow,
              checks: batchOpts.checks,
              enforceChecks: batchOpts.enforceChecks,
              rowOffset,
            });
            rowOffset += slice.length;
            if (packed.skippedCount > 0) rowsSkipped += BigInt(packed.skippedCount);
            if (packed.errors.length > 0) errorsAll.push(...packed.errors);
            if (packed.quarantined.length > 0) {
              rowsQuarantined += BigInt(packed.quarantined.length);
              quarantinedAll.push(...packed.quarantined);
              await sendDeadLetter(packed.quarantined);
            }
            if (packed.validCount === 0) continue;
            if (wireFormat === "ArrowStream") {
              const bytes = arrowCodec!.encode(packed.table);
              await sendPayload(packed.columns, bytes, packed.validCount, "ArrowStream");
            } else {
              const dtypes = packed.columns.map((n) => target.schemaCols?.find((c) => c.name === n)?.dtype ?? parseDtype("String"));
              const bytes = encodeJsonEachRow(packed.columns, packed.normalizedCols, packed.validCount, dtypes);
              await sendPayload(packed.columns, bytes, packed.validCount, "JSONEachRow");
            }
          }
        };

        const sendTable = async (tbl: ResultTable): Promise<void> => {
          if (tbl.numRows === 0) return;
          for (let start = 0; start < tbl.numRows; start += batchRows) {
            const end = Math.min(tbl.numRows, start + batchRows);
            const slice = start === 0 && end === tbl.numRows ? tbl : tbl.slice(start, end);
            if (hasInsertPlugins) {
              await sendRows(slice.toObjects());
              continue;
            }
            const packed = validateTableBatch(slice, target, opts.columns);
            if (wireFormat === "ArrowStream") {
              const bytes = arrowCodec!.encode(packed.table);
              await sendPayload(packed.columns, bytes, slice.numRows, "ArrowStream");
            } else {
              const dtypes = packed.columns.map((n) => target.schemaCols?.find((c) => c.name === n)?.dtype ?? parseDtype("String"));
              const bytes = encodeJsonEachRow(packed.columns, packed.normalizedCols, slice.numRows, dtypes);
              await sendPayload(packed.columns, bytes, slice.numRows, "JSONEachRow");
            }
          }
        };

        const sendArrowBytes = async (rawBytes: Uint8Array): Promise<void> => {
          if (rawBytes.byteLength === 0) fail("E-STREAM-TRUNCATED", "ArrowStream insert payload is empty.");
          if (!arrowCodec) fail("E-CAPABILITY", 'ArrowStream insert requires "@chdf/chdf/arrow" codec.');
          const framingErr = arrowCodec.checkFraming(rawBytes);
          if (framingErr) fail("E-STREAM-TRUNCATED", framingErr);
          if (hasInsertPlugins || writer.preferredInsertFormat === "json" || opts.format === "json") {
            const decoded = arrowCodec.decode(rawBytes, {
              queryId: "arrow-insert",
              planHash: "arrow-insert",
              complete: true,
              order: "arbitrary",
              approximate: [],
              cache: "none",
              advice: [],
              ledger: { laws: [], entries: [] },
            });
            await sendTable(decoded);
            return;
          }
          const cols = opts.columns !== undefined ? resolveInsertColumns(opts.columns, target.schemaCols, [], target.label).names : [];
          await sendPayload(cols, rawBytes, 0, "ArrowStream");
        };

        try {
          if (data instanceof Uint8Array) {
            await sendArrowBytes(data);
          } else if (isResultTable(data)) {
            await sendTable(data);
          } else if (Array.isArray(data)) {
            await sendRows(data);
          } else if (isAsyncIterable(data)) {
            let pendingRows: unknown[] = [];
            for await (const chunk of data) {
              if (chunk instanceof Uint8Array) {
                if (pendingRows.length > 0) {
                  await sendRows(pendingRows);
                  pendingRows = [];
                }
                await sendArrowBytes(chunk);
              } else if (isResultTable(chunk)) {
                if (pendingRows.length > 0) {
                  await sendRows(pendingRows);
                  pendingRows = [];
                }
                await sendTable(chunk);
              } else if (Array.isArray(chunk)) {
                for (let i = 0; i < chunk.length; i++) {
                  pendingRows.push(chunk[i]);
                  if (pendingRows.length >= batchRows) {
                    await sendRows(pendingRows);
                    pendingRows = [];
                  }
                }
              } else {
                fail("E-TYPE", "insert() AsyncIterable must yield rows arrays, Tables, or ArrowStream Uint8Array chunks.");
              }
            }
            if (pendingRows.length > 0) await sendRows(pendingRows);
          } else {
            fail("E-TYPE", "insert() data must be a row array, Table, AsyncIterable, or ArrowStream Uint8Array.");
          }
        } finally {
          if (batches > 0) {
            cacheHandle.invalidate({ alias: target.label });
          }
        }

        return Object.freeze({
          table: target.label,
          rowsWritten,
          bytesSent,
          batches,
          format: chosenFormat,
          queryIds: Object.freeze(queryIds),
          ...(queryIds.length === 1 ? { queryId: queryIds[0]! } : {}),
          ...(opts.onInvalidRow === "skip" || rowsSkipped > 0n ? { rowsSkipped } : {}),
          ...(opts.onInvalidRow === "quarantine" || rowsQuarantined > 0n ? { rowsQuarantined, quarantined: Object.freeze(quarantinedAll) } : {}),
          ...(errorsAll.length > 0 ? { errors: Object.freeze(errorsAll) } : {}),
        });
      }),

      exec: takes("exec", "2 signal queryId settings headers headerTimeout timeout logComment traceparent", async (
        rawStmt: unknown,
        rawOptions?: unknown,
      ): Promise<ExecResult> => {
        checkConnected();
        for (const plugin of activePlugins) {
          const rlsCfg = getTenantRlsPluginConfig(plugin);
          if (rlsCfg && !rlsCfg.allowRawQuery) {
            fail("E-ROLE", "tenantRlsPlugin refuses unanalyzable conn.exec() statements under mandatory tenant isolation.", {
              suggestion: "Use conn.insert() for tenant-isolated writes, or pass { allowRawQuery: true } only for trusted admin statements.",
            });
          }
        }
        const opts = (rawOptions === undefined ? {} : given(rawOptions, "exec", "signal", "queryId", "settings", "headers", "headerTimeout", "timeout", "logComment", "traceparent")) as WriteOptions;
        const writer = transportWriters.get(transport) ?? getDirectWriter(transport);
        if (!writer) {
          return fail("E-CAPABILITY", "This transport does not support Connection.exec().", {
            suggestion: "Use connect({ url }) or connectLocal() for writes/DDL.",
          });
        }
        const customQueryId = validateQueryId(opts.queryId);
        const queryId = customQueryId ?? makeQueryId();
        const customHeaders = opts.headers !== undefined ? validateHeaders(opts.headers, "exec({ headers })") : undefined;
        const reqLogComment = validateLogComment(opts.logComment, "exec({ logComment })");
        const reqTraceparent = opts.traceparent !== undefined ? validateTraceparent(opts.traceparent) : undefined;
        if (opts.headerTimeout !== undefined) parseOptionalTimeoutMs(opts.headerTimeout);
        if (opts.timeout !== undefined) parseOptionalTimeoutMs(opts.timeout);

        let sqlText: string;
        let params: Readonly<Record<string, unknown>> | undefined;
        let mergedSettings: Record<string, string> = {};
        let planHash: string | undefined;
        const invalidatedTables: string[] = [];

        if (rawStmt !== null && typeof rawStmt === "object" && "wireSql" in rawStmt && "unbound" in rawStmt) {
          const compiled = rawStmt as Compiled;
          const tgt = compiledInsertTarget(compiled);
          if (tgt && activePlugins.length > 0) {
            const transformedSource = applyFramePlugins(tgt.sourceFrame);
            const recompiled = applyQueryPlugins(
              transformedSource.sql(tgt.compileOptions) as unknown as CompiledQuery,
            ) as unknown as Compiled;
            const missingReq = recompiled.unbound.filter((p) => p.required);
            if (missingReq.length > 0) {
              fail("E-UNBOUND", `Required parameter${missingReq.length > 1 ? "s" : ""} not bound: ${missingReq.map((p) => p.name).join(", ")} (S26).`);
            }
            let selectSql = (recompiled.wireSql || recompiled.sql).replace(/(?:\s+FORMAT\s+\S+)?\s*;?\s*$/i, "");
            const boundParams: BoundParam[] = [...recompiled.params];
            const unboundParams: ParamInfo[] = [...recompiled.unbound];
            const finalInsertCols: string[] = [...tgt.insertCols];
            const rlsConfigs = activePlugins
              .map(getTenantRlsPluginConfig)
              .filter((c): c is TenantRlsPluginConfig => c !== undefined);
            if (rlsConfigs.length > 0) {
              const tgtDb =
                tgt.database ??
                defaultDatabase ??
                (activeSnapshot.tables.find((tb) => tb.table === tgt.table)?.database ?? "");
              const tgtLabel = tgtDb ? `${tgtDb}.${tgt.table}` : tgt.table;
              let resolvedTargetCols: readonly { readonly name: string; readonly rt: RType }[] | undefined =
                tgt.targetCols && tgt.targetCols.length > 0 ? tgt.targetCols : undefined;
              if (!resolvedTargetCols) {
                const tbInfo = tgtDb
                  ? activeSnapshot.tables.find((tb) => tb.database === tgtDb && tb.table === tgt.table) ??
                    openedTableInfos.get(`${tgtDb}.${tgt.table}`)
                  : activeSnapshot.tables.find((tb) => tb.table === tgt.table);
                if (tbInfo) {
                  resolvedTargetCols = tbInfo.columns.map((c) => ({ name: c.name, rt: typeOf(c.typeText) }));
                }
              }
              const boundByName = new Map(boundParams.map((p) => [p.name, p]));
              const usedParamNames = new Set([...boundParams.map((p) => p.name), ...unboundParams.map((p) => p.name)]);
              const appendedSelectExprs: string[] = [];
              const whereChecks: string[] = [];

              const inspectProjectedTenant = (
                rootNode: PlanNode,
                outColName: string,
                expectedCanon: Canonical,
                expectedRaw: unknown,
              ): "verified_equal" | "dynamic" => {
                let cur: PlanNode = rootNode;
                let colName = outColName;
                for (let depth = 0; depth < 64; depth++) {
                  if (
                    cur.kind === "limit" ||
                    cur.kind === "limitBy" ||
                    cur.kind === "sort" ||
                    cur.kind === "distinct" ||
                    cur.kind === "filter" ||
                    cur.kind === "annotate" ||
                    cur.kind === "expect" ||
                    cur.kind === "drop"
                  ) {
                    cur = cur.source;
                    continue;
                  }
                  if (cur.kind === "rename") {
                    const pair = cur.pairs.find(([, to]) => to === colName);
                    if (pair) colName = pair[0];
                    cur = cur.source;
                    continue;
                  }
                  if (cur.kind === "project") {
                    const entry = cur.exprs.find(([n]) => n === colName);
                    if (!entry) return "dynamic";
                    const expr = entry[1];
                    if (expr.kind === "col") {
                      colName = expr.name;
                      cur = cur.source;
                      continue;
                    }
                    if (expr.kind === "lit") {
                      if (expr.value === null || (expr.value !== expectedCanon && !isSameTenantValue(expr.value, expectedRaw))) {
                        fail(
                          "E-ROLE",
                          `tenantRlsPlugin: insertInto projects ${JSON.stringify(outColName)}=${JSON.stringify(expr.value)}, expected ${JSON.stringify(expectedRaw)}.`,
                        );
                      }
                      return "verified_equal";
                    }
                    if (expr.kind === "param") {
                      const bp = boundByName.get(expr.name);
                      if (bp) {
                        if (bp.value === null || (bp.value !== expectedCanon && !isSameTenantValue(bp.value, expectedRaw))) {
                          fail(
                            "E-ROLE",
                            `tenantRlsPlugin: insertInto parameter ${JSON.stringify(expr.name)} has ${JSON.stringify(bp.value)}, expected ${JSON.stringify(expectedRaw)}.`,
                          );
                        }
                        return "verified_equal";
                      }
                    }
                    return "dynamic";
                  }
                  if (cur.kind === "inline") {
                    const ci = cur.columns.findIndex(([n]) => n === colName);
                    const bp = ci >= 0 ? boundByName.get(cur.param) : undefined;
                    if (ci >= 0 && bp && Array.isArray(bp.value)) {
                      for (let r = 0; r < bp.value.length; r++) {
                        const row = bp.value[r];
                        const cell = Array.isArray(row) ? row[ci] : undefined;
                        if (cell === null || cell === undefined || (cell !== expectedCanon && !isSameTenantValue(cell, expectedRaw))) {
                          fail(
                            "E-ROLE",
                            `tenantRlsPlugin: insertInto inline row ${r} has ${colName}=${JSON.stringify(cell)}, expected ${JSON.stringify(expectedRaw)}.`,
                          );
                        }
                      }
                      return "verified_equal";
                    }
                    return "dynamic";
                  }
                  break;
                }
                return "dynamic";
              };

              for (const rlsCfg of rlsConfigs) {
                if (rlsCfg.isExempt(tgtDb, tgt.table)) continue;
                if (!resolvedTargetCols) {
                  fail(
                    "E-ROLE",
                    `tenantRlsPlugin: cannot insertInto unknown table ${JSON.stringify(tgtLabel)} (not present in catalog snapshot).`,
                    { suggestion: `Pass a typed table Frame, refresh the catalog, or list ${JSON.stringify(tgtLabel)} in exemptTables.` },
                  );
                }
                const tenantTargetCol = resolvedTargetCols.find((c) => c.name === rlsCfg.column);
                if (!tenantTargetCol) {
                  fail(
                    "E-ROLE",
                    `tenantRlsPlugin: cannot insertInto ${tgtLabel} because it lacks tenant column ${JSON.stringify(rlsCfg.column)}.`,
                  );
                }
                const tenantBaseRt = nullable(tenantTargetCol.rt, false);
                const tenantCanon = canonical(rlsCfg.value, tenantBaseRt, `tenantRlsPlugin(${JSON.stringify(rlsCfg.column)})`);
                const tenantSlotType = slotType(tenantBaseRt.text);
                let pName = `_chdf_rls_ins_${rlsCfg.column}`;
                while (usedParamNames.has(pName)) pName += "_";

                const colIdx = finalInsertCols.indexOf(rlsCfg.column);
                if (colIdx < 0) {
                  usedParamNames.add(pName);
                  boundParams.push({ name: pName, type: tenantSlotType, value: tenantCanon });
                  finalInsertCols.push(rlsCfg.column);
                  appendedSelectExprs.push(
                    `, {${pName}:${tenantSlotType}} AS ${quoteIdent(`_chdf_rls_col_${finalInsertCols.length}`)}`,
                  );
                } else {
                  const srcOutCol = transformedSource.cols[colIdx]?.name ?? rlsCfg.column;
                  const status = inspectProjectedTenant(transformedSource.node, srcOutCol, tenantCanon, rlsCfg.value);
                  if (status === "dynamic") {
                    usedParamNames.add(pName);
                    boundParams.push({ name: pName, type: tenantSlotType, value: tenantCanon });
                    whereChecks.push(
                      `throwIf(ifNull(_chdf_ins.${quoteIdent(srcOutCol)} != {${pName}:${tenantSlotType}}, 1), 'tenantRlsPlugin: cross-tenant insertInto value') = 0`,
                    );
                  }
                }
              }

              if (appendedSelectExprs.length > 0 || whereChecks.length > 0) {
                selectSql = `SELECT _chdf_ins.*${appendedSelectExprs.join("")} FROM (${selectSql}) AS _chdf_ins${
                  whereChecks.length > 0 ? ` WHERE ${whereChecks.join(" AND ")}` : ""
                }`;
              }
            }
            const tgtSql =
              tgt.database !== undefined
                ? `${quoteIdent(tgt.database)}.${quoteIdent(tgt.table)}`
                : quoteIdent(tgt.table);
            sqlText = `INSERT INTO ${tgtSql} (${finalInsertCols.map(quoteIdent).join(", ")}) ${selectSql}`;
            params = wireParams({ params: boundParams, unbound: unboundParams });
            for (const [k, v] of compiled.settings) mergedSettings[k] = v;
            for (const [k, v] of recompiled.settings) mergedSettings[k] = v;
            if (opts.settings) Object.assign(mergedSettings, validateUserSettings(opts.settings, "exec({ settings })"));
            planHash = recompiled.planHash;
            const alias = tgt.database !== undefined ? `${tgt.database}.${tgt.table}` : defaultDatabase !== undefined ? `${defaultDatabase}.${tgt.table}` : tgt.table;
            invalidatedTables.push(alias);
          } else {
            const missingReq = compiled.unbound.filter((p) => p.required);
            if (missingReq.length > 0) {
              fail("E-UNBOUND", `Required parameter${missingReq.length > 1 ? "s" : ""} not bound: ${missingReq.map((p) => p.name).join(", ")} (S26).`);
            }
            sqlText = (compiled.wireSql || compiled.sql).replace(/;\s*$/, "");
            params = wireParams({ params: compiled.params, unbound: compiled.unbound });
            for (const [k, v] of compiled.settings) mergedSettings[k] = v;
            if (opts.settings) Object.assign(mergedSettings, validateUserSettings(opts.settings, "exec({ settings })"));
            planHash = compiled.planHash;
            if (tgt) {
              const alias = tgt.database !== undefined ? `${tgt.database}.${tgt.table}` : defaultDatabase !== undefined ? `${defaultDatabase}.${tgt.table}` : tgt.table;
              invalidatedTables.push(alias);
            }
          }
        } else if (rawStmt !== null && typeof rawStmt === "object" && "sql" in rawStmt && typeof (rawStmt as { sql: unknown }).sql === "string") {
          const bound = bindExecStatement(rawStmt as ExecStatement);
          sqlText = bound.sql;
          params = Object.keys(bound.wireParams).length > 0 ? bound.wireParams : undefined;
          if (opts.settings) mergedSettings = { ...validateUserSettings(opts.settings, "exec({ settings })") };
        } else {
          return fail("E-TYPE", "exec() requires a CompiledQuery (from frame.insertInto()) or an { sql, params? } object.");
        }

        const tracker = startTracked(queryId, planHash, "exec", "none");
        try {
          const resp = await writer.exec({
            queryId,
            sql: sqlText,
            ...(params ? { params } : {}),
            ...(Object.keys(mergedSettings).length ? { settings: mergedSettings } : {}),
            ...(planHash !== undefined ? { planHash } : {}),
            ...(opts.signal ? { signal: opts.signal } : {}),
            ...(opts.headerTimeout !== undefined ? { headerTimeout: opts.headerTimeout } : {}),
            ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
            ...(reqLogComment !== undefined ? { logComment: reqLogComment } : {}),
            ...(customHeaders ? { headers: customHeaders } : {}),
            ...(reqTraceparent !== undefined ? { traceparent: reqTraceparent } : {}),
          });
          for (const alias of invalidatedTables) cacheHandle.invalidate({ alias });
          tracker.queryId = resp.queryId;
          if (resp.httpStatus !== undefined) tracker.httpStatus = resp.httpStatus;
          finishTracked(tracker, undefined, Number(resp.bytesWritten), Number(resp.rowsWritten), "none");
          return Object.freeze({
            queryId: resp.queryId,
            rowsWritten: resp.rowsWritten,
            bytesWritten: resp.bytesWritten,
            elapsedMs: resp.elapsedMs,
            invalidatedTables: Object.freeze(invalidatedTables),
          });
        } catch (err) {
          if (err instanceof Error && err.message.includes("tenantRlsPlugin: cross-tenant insertInto value")) {
            throw failTracked(
              tracker,
              new ChdfError("E-ROLE", "tenantRlsPlugin: insertInto produced a cross-tenant or NULL tenant value."),
            );
          }
          throw failTracked(tracker, err);
        }
      }),

      observe: takes("observe", "2 signal slot budget skipEstimate verify onProgress headerTimeout timeout logComment headers settings queryId traceparent cache retry params columns", async (rawTables: unknown, rawOptions?: ExecOptions & { readonly columns?: readonly string[] }): Promise<Connection> => {
        checkConnected();
        if (!Array.isArray(rawTables)) fail("E-TYPE", "observe() takes an array of { database, table } entries.");
        const targets: TableName[] = rawTables.map((entry, idx) => {
          if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
            fail("E-TYPE", `observe() entry ${idx} must be a { database, table } object.`);
          }
          const rec = entry as Record<string, unknown>;
          return { database: userName(rec["database"], "A database"), table: userName(rec["table"], "A table") };
        });
        const collected: Observations[] = [];
        for (const target of targets) {
          const tblInfo = tableInfoByKey.get(`${target.database}\0${target.table}`);
          const tblFrame = target.database in frozenDb ? frozenDb[target.database]![target.table] : undefined;
          if (!tblInfo || !(tblFrame instanceof Table)) {
            fail("E-NAME", `The catalog has no table ${JSON.stringify(target.table)} in ${JSON.stringify(target.database)} to observe.`, { suggestion: "Observe a table present in the connection's catalog." });
          }
          const obs = await observeOneTable(tblFrame, tblInfo, rawOptions);
          collected.push(...obs);
        }
        const nextSnapshot: CatalogSnapshot = collected.length
          ? { ...curSnapshot, observations: mergeObservations(curSnapshot.observations, collected) }
          : curSnapshot;
        const nextCat = buildCatalog(nextSnapshot, roles ? { roles } : undefined) as Catalog;
        return wrapCatalog(nextSnapshot, nextCat, roles);
      }),

      withPlugin: takes("withPlugin", 1, (rawPlugin: unknown): Connection => {
        if (!isPlainObject(rawPlugin) || typeof (rawPlugin as { name?: unknown }).name !== "string" || !(rawPlugin as { name: string }).name.length) {
          fail("E-TYPE", "withPlugin() requires a plugin object with a non-empty string 'name'.");
        }
        const plugin = rawPlugin as unknown as ConnectionPlugin;
        return buildConnection(curSnapshot, capabilities, transport, {
          ...options,
          ...(roles ? { roles } : {}),
          plugins: Object.freeze([...activePlugins, plugin]),
        });
      }),

      doctor: takes("doctor", 0, (): DoctorReport => buildDoctorReport(capabilities, doctorDiagnostics)),

      disconnect: takes("disconnect", 0, async (): Promise<void> => {
        disconnected = true;
        for (const tok of activeCacheWrites) tok.invalidated = true;
        resultCache.clear();
        valuesCache.clear();
        describeCache.clear();
        arrowCache.clear();
        estimateCache.clear();
        schemaCache.clear();
        scheduler.abortAll();
        if (persistentCache) await persistentCache.clear();
        const closable = transport as { readonly close?: () => Promise<void> | void };
        if (typeof closable.close === "function") await closable.close();
      }),
    };

    if (typeof Symbol !== "undefined" && "asyncDispose" in Symbol) {
      Object.defineProperty(conn, Symbol.asyncDispose, {
        value: (): Promise<void> => (conn["disconnect"] as () => Promise<void>)(),
      });
    }
    attachInspectHooks(
      conn,
      () =>
        `Connection(ClickHouse ${capabilities.serverVersion} · ${curSnapshot.tables.length} table${curSnapshot.tables.length === 1 ? "" : "s"} · ${capabilities.codec}${disconnected ? " · disconnected" : ""})`,
    );
    const frozenConn = Object.freeze(conn) as unknown as Connection;
    connSnapshots.set(frozenConn, curSnapshot);
    connTransports.set(frozenConn, transport);
    if (activePlugins.length > 0) {
      connFramePlugins.set(frozenConn, applyFramePlugins);
      const rlsConfigs = activePlugins
        .map(getTenantRlsPluginConfig)
        .filter((c): c is TenantRlsPluginConfig => c !== undefined);
      if (rlsConfigs.length > 0) {
        connRlsConfigs.set(frozenConn, Object.freeze(rlsConfigs));
        if (rlsConfigs.some((cfg) => !cfg.allowRawQuery)) connStrictRls.set(frozenConn, true);
      }
      if (activePlugins.some((p) => Boolean(p.transformInsert))) {
        connHasInsertPlugins.set(frozenConn, true);
      }
    }
    connRebuilders.set(frozenConn, (nextSnap: CatalogSnapshot, nextRoles?: readonly RoleOverlayInput[]): Connection => {
      activeSnapshot = nextSnap;
      const effectiveRoles = nextRoles ?? roles;
      const nextCat = buildCatalog(nextSnap, effectiveRoles ? { roles: effectiveRoles } : undefined) as Catalog;
      activeCatalogVersion = nextCat.catalogVersion;
      return wrapCatalog(nextSnap, nextCat, effectiveRoles);
    });
    return frozenConn;
  };

  return wrapCatalog(snapshot, baseCat, options.roles);
}

const connSnapshots = new WeakMap<object, CatalogSnapshot>();
const connTransports = new WeakMap<object, Transport>();
const transportWriters = new WeakMap<object, TransportWriter>();
const execTransports = new WeakMap<FrameExecutor, Transport>();
const execFramePlugins = new WeakMap<FrameExecutor, (frame: Fr) => Fr>();
const execStrictRls = new WeakMap<FrameExecutor, boolean>();
const connFramePlugins = new WeakMap<object, (frame: Fr) => Fr>();
const connStrictRls = new WeakMap<object, boolean>();
const connRlsConfigs = new WeakMap<object, readonly TenantRlsPluginConfig[]>();
const connHasInsertPlugins = new WeakMap<object, boolean>();
const connRebuilders = new WeakMap<object, (nextSnapshot: CatalogSnapshot, nextRoles?: readonly RoleOverlayInput[]) => Connection>();

/** @internal Register a non-retrying write implementation for a transport (e.g. `chdb`; ADR 0238). */
export function registerTransportWriter(transport: object, writer: TransportWriter): void {
  transportWriters.set(transport, writer);
}

/** @internal Read the underlying `CatalogSnapshot` for a `Connection` (used by `chdf pull --profile` and `connectLocal().refresh()`). */
export function connectionSnapshot(conn: Connection): CatalogSnapshot | undefined {
  return connSnapshots.get(conn);
}

/** @internal Rebuild a `Connection`'s catalog snapshot while preserving shared cache, persistentCache, clock, scheduler, and options. */
export function rebuildConnectionCatalog(
  conn: Connection,
  nextSnapshot: CatalogSnapshot,
  nextRoles?: readonly RoleOverlayInput[],
): Connection {
  const rebuild = connRebuilders.get(conn);
  if (!rebuild) fail("E-CAPABILITY", "This connection does not support in-place catalog refresh.");
  return rebuild(nextSnapshot, nextRoles);
}

/** @internal Associate a wrapper connection object (e.g. `LocalConnection`) with its underlying `Transport`. */
export function registerConnectionTransport(conn: object, transport: Transport): void {
  connTransports.set(conn, transport);
}

/** @internal Forward snapshot and plugin metadata from an inner `Connection` onto a wrapper (`LocalConnection`; ADR 0262, 0265). */
export function forwardConnectionMetadata(wrapper: object, inner: object): void {
  const snap = connSnapshots.get(inner);
  if (snap) connSnapshots.set(wrapper, snap);
  const fp = connFramePlugins.get(inner);
  if (fp) connFramePlugins.set(wrapper, fp);
  if (connStrictRls.get(inner) === true) connStrictRls.set(wrapper, true);
  const rlsCfgs = connRlsConfigs.get(inner);
  if (rlsCfgs) connRlsConfigs.set(wrapper, rlsCfgs);
  if (connHasInsertPlugins.get(inner) === true) connHasInsertPlugins.set(wrapper, true);
}

/** @internal Read active `tenantRlsPlugin` configurations attached to `conn`, if any (ADR 0265). */
export function getConnectionTenantRlsConfigs(conn: unknown): readonly TenantRlsPluginConfig[] {
  return conn !== null && typeof conn === "object" ? connRlsConfigs.get(conn) ?? [] : [];
}

/** @internal True if `conn` has one or more plugins defining `transformInsert` (ADR 0265). */
export function hasConnectionInsertPlugins(conn: unknown): boolean {
  return conn !== null && typeof conn === "object" && connHasInsertPlugins.get(conn) === true;
}

/** @internal Read the underlying `Transport` for a `Connection` or `LocalConnection` (used by `chdf explain`). */
export function connectionTransport(conn: object): Transport | undefined {
  return connTransports.get(conn);
}

/** @internal Read the underlying `Transport` for an attached `Frame` (used by `chdf explain`). */
export function frameTransport(frame: unknown): Transport | undefined {
  if (!(frame instanceof Fr)) return undefined;
  const ex = execOf(frame);
  return ex ? execTransports.get(ex) : undefined;
}

/** @internal Apply connection-level frame plugins (such as `tenantRlsPlugin`) to a `Frame` (used by `tableDiff` and `runDataChecks`; ADR 0262). */
export function applyConnectionFramePlugins(conn: unknown, frame: Fr): Fr {
  if (conn !== null && typeof conn === "object") {
    const fn = connFramePlugins.get(conn);
    if (fn) return fn(frame);
  }
  const ex = execOf(frame);
  const exFn = ex ? execFramePlugins.get(ex) : undefined;
  return exFn ? exFn(frame) : frame;
}

/** @internal True if `conn` (or a Frame attached to a connection) has an active strict `tenantRlsPlugin` (`!allowRawQuery`; ADR 0262). */
export function hasStrictTenantRls(conn: unknown): boolean {
  if (conn === null || typeof conn !== "object") return false;
  if (connStrictRls.get(conn) === true) return true;
  if (conn instanceof Fr) {
    const ex = execOf(conn);
    return ex !== undefined && execStrictRls.get(ex) === true;
  }
  return false;
}

export const CONNECT_URL_OPTS =
  "auth databases database snapshot transport budget cache roles observe concurrency idleTimeout retry headerTimeout timeout logComment headers settings fetch onEvent traceparent arrowCompression paramsInBody maxExternalBytes maxExternalRows";
const CONNECT_URL_OPT_KEYS = CONNECT_URL_OPTS.split(" ");

/** Connect to a ClickHouse server, probe its capabilities, and return a `Connection` (§4.1, §9.1). */
export function connectImpl(
  urlOrOptions: unknown,
  maybeOptions?: unknown,
  internal?: { readonly now?: () => string },
): Promise<Connection> {
  if (internal?.now !== undefined && typeof internal.now !== "function") {
    fail("E-TYPE", "connect({ now }) must be a function.");
  }
  let opts: ConnectOptions;
  if (typeof urlOrOptions === "string") {
    const rest = maybeOptions === undefined ? {} : (given(maybeOptions, "connect", ...CONNECT_URL_OPT_KEYS) as ConnectUrlOptions);
    opts = { ...rest, url: urlOrOptions };
  } else {
    if (maybeOptions !== undefined) {
      fail("E-TYPE", "connect() takes either (url, options?) or ({ url, ... }).");
    }
    if (urlOrOptions === null || typeof urlOrOptions !== "object" || Array.isArray(urlOrOptions)) {
      fail("E-TYPE", "connect() takes a URL string or an options record with { url }.");
    }
    given(urlOrOptions, "connect", "url", ...CONNECT_URL_OPT_KEYS);
    opts = urlOrOptions as ConnectOptions;
  }
  if (typeof opts.url === "string" && /^https?:/i.test(opts.url)) {
    validateBaseUrl(opts.url);
  }
  if (opts.observe !== undefined && opts.observe !== "explicit" && opts.observe !== "auto") {
    fail("E-TYPE", `connect({ observe }) must be "explicit" or "auto", not ${String(opts.observe)}.`);
  }
  if (opts.fetch !== undefined && typeof opts.fetch !== "function") {
    fail("E-TYPE", "connect({ fetch }) must be a function.");
  }
  if (opts.onEvent !== undefined && typeof opts.onEvent !== "function") {
    fail("E-TYPE", "connect({ onEvent }) must be a function.");
  }
  if (opts.paramsInBody !== undefined && typeof opts.paramsInBody !== "boolean") {
    fail("E-TYPE", "connect({ paramsInBody }) must be a boolean.");
  }
  const validatedBudget = opts.budget !== undefined ? validateBudget(opts.budget) : undefined;
  const validatedCache = opts.cache !== undefined ? validateCacheOptions(opts.cache) : undefined;
  if (opts.retry !== undefined) validateRetryOptions(opts.retry);
  if (opts.headerTimeout !== undefined) parseOptionalTimeoutMs(opts.headerTimeout);
  if (opts.timeout !== undefined) parseOptionalTimeoutMs(opts.timeout);
  const validatedLogComment = validateLogComment(opts.logComment, "connect({ logComment })");
  const validatedHeaders = opts.headers !== undefined ? validateHeaders(opts.headers, "connect({ headers })") : undefined;
  const validatedSettings = opts.settings !== undefined ? validateUserSettings(opts.settings, "connect({ settings })") : undefined;
  const validatedDatabase = opts.database !== undefined ? validateDatabaseName(opts.database, "connect({ database })") : undefined;
  const validatedTraceparent = validateTraceparentHook(opts.traceparent);
  const validatedArrowComp = validateArrowCompression(opts.arrowCompression);
  const transport =
    opts.transport ??
    createDirectTransport({
      url: opts.url,
      ...(opts.auth ? { auth: opts.auth } : {}),
      ...(opts.idleTimeout ? { idleTimeout: opts.idleTimeout } : {}),
      ...(opts.headerTimeout ? { headerTimeout: opts.headerTimeout } : {}),
      ...(opts.timeout ? { timeout: opts.timeout } : {}),
      ...(opts.retry !== undefined ? { retry: opts.retry } : {}),
      ...(validatedHeaders ? { headers: validatedHeaders } : {}),
      ...(validatedLogComment ? { logComment: validatedLogComment } : {}),
      ...(validatedSettings ? { settings: validatedSettings } : {}),
      ...(validatedDatabase !== undefined ? { database: validatedDatabase } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.paramsInBody ? { paramsInBody: true } : {}),
      ...(opts.arrowCompression !== undefined ? { arrowCompression: validatedArrowComp } : {}),
      ...(opts.maxExternalBytes !== undefined ? { maxExternalBytes: opts.maxExternalBytes } : {}),
      ...(opts.maxExternalRows !== undefined ? { maxExternalRows: opts.maxExternalRows } : {}),
    });

  return (async () => {
    const endpoint = opts.url ?? "direct";
    const explicitIdentity = validatedCache?.identity;
    const identity = identityOfAuth(opts.auth, explicitIdentity);
    const tokenWithoutIdentity = Boolean(
      validatedCache?.persistent === true && opts.auth && "token" in opts.auth && explicitIdentity === undefined,
    );
    const allowPersistent = validatedCache?.persistent === true && !tokenWithoutIdentity;
    const opfsWarning = tokenWithoutIdentity
      ? "Persistent OPFS cache disabled: { auth: { token } } combined with cache: { persistent: true } without cache.identity falls back to in-memory cache only."
      : undefined;
    if (opfsWarning) {
      emitEvent(opts.onEvent, {
        type: "warning",
        queryId: "",
        elapsedMs: 0,
        message: opfsWarning,
      });
    }
    const doctorDiagnostics: readonly DoctorDiagnostic[] = opfsWarning
      ? [
          Object.freeze({
            capability: "Persistent cache (OPFS)",
            using: "In-memory cache only",
            reason: "Bearer { token } auth requires an explicit cache.identity to partition persistent OPFS entries across principals.",
            fix: "Set cache: { persistent: true, identity: '<principal-id>' }",
            warning: opfsWarning,
          }),
        ]
      : [];
    const hdrSeed = canonicalHeaders(validatedHeaders);
    const opfsSeed = hdrSeed ? `${endpoint}\0${identity}\0${hdrSeed}` : `${endpoint}\0${identity}`;
    let persistentCache: PersistentCache | undefined;
    if (allowPersistent) {
      persistentCache = new PersistentCache(
        opfsSeed,
        validatedCache!.memoryBytes > 0 ? validatedCache!.memoryBytes : DEFAULT_MEMORY_CACHE_BYTES,
      );
      await persistentCache.prepare();
    }
    const probed = await transport.probe();
    const introspectDbs = opts.databases ?? (validatedDatabase !== undefined ? [validatedDatabase] : undefined);
    const isHttp = !(opts.url ?? "direct").startsWith("chdb://");
    const seqIntrospect =
      (isHttp && validatedSettings?.["session_id"] !== undefined) ||
      (opts.concurrency !== undefined && opts.concurrency <= 1);
    const snapshot = (
      (opts.snapshot as CatalogSnapshotInput | undefined) ??
      probed.catalog ??
      (await introspectSnapshot(transport, probed.capabilities, introspectDbs, undefined, true, seqIntrospect))
    ) as CatalogSnapshot;
    const nowOpt = internal?.now ?? (opts as { readonly now?: () => string }).now;
    let conn = buildConnection(snapshot, probed.capabilities, transport, {
      ...(typeof nowOpt === "function" ? { now: nowOpt } : {}),
      ...(opts.roles ? { roles: opts.roles } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      ...(opts.databases ? { databases: opts.databases } : {}),
      ...(validatedDatabase !== undefined ? { database: validatedDatabase } : {}),
      ...(validatedBudget ? { budget: validatedBudget } : {}),
      ...(validatedCache ? { cache: validatedCache } : {}),
      ...(persistentCache ? { persistentCache } : {}),
      ...(opts.url ? { endpoint: opts.url } : {}),
      ...(explicitIdentity !== undefined ? { identity: explicitIdentity } : {}),
      ...(opts.auth ? { auth: opts.auth } : {}),
      ...(opts.observe ? { observe: opts.observe } : {}),
      ...(opts.headerTimeout ? { headerTimeout: opts.headerTimeout } : {}),
      ...(opts.timeout ? { timeout: opts.timeout } : {}),
      ...(validatedLogComment ? { logComment: validatedLogComment } : {}),
      ...(validatedHeaders ? { headers: validatedHeaders } : {}),
      ...(validatedSettings ? { settings: validatedSettings } : {}),
      ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
      ...(validatedTraceparent !== undefined ? { traceparent: validatedTraceparent } : {}),
      ...(doctorDiagnostics.length ? { doctorDiagnostics } : {}),
    });
    if (opts.observe === "auto" && transport.kind !== "endpoint") {
      const already = new Set((snapshot.observations ?? []).map((o) => `${o.database}\0${o.table}`));
      const maxTables = validatedBudget?.discoveryTables ?? DEFAULT_DISCOVERY_TABLES;
      const toObserve = snapshot.tables.filter((tb) => !already.has(`${tb.database}\0${tb.table}`)).slice(0, maxTables);
      for (const tb of toObserve) {
        try {
          conn = await conn.observe([{ database: tb.database, table: tb.table }]);
        } catch {
          // §4.5: automatic reads never fail the connection; leave table unobserved on error.
        }
      }
    }
    return conn;
  })();
}

function readAmbientEnv(name: string): string | undefined {
  const g = globalThis as {
    readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> };
    readonly Deno?: { readonly env?: { readonly get?: (key: string) => string | undefined } };
  };
  let raw: string | undefined;
  if (g.process && typeof g.process === "object" && g.process.env && typeof g.process.env === "object") {
    raw = g.process.env[name];
  } else if (g.Deno?.env && typeof g.Deno.env.get === "function") {
    raw = g.Deno.env.get(name);
  }
  return typeof raw === "string" ? raw : undefined;
}

async function readAmbientSnapshotFile(filePath: string): Promise<CatalogSnapshot> {
  const g = globalThis as {
    readonly process?: { readonly getBuiltinModule?: (id: string) => unknown };
    readonly Deno?: { readonly readTextFile?: (path: string) => Promise<string> };
    readonly Bun?: { readonly file?: (path: string) => { readonly text?: () => Promise<string> } };
  };
  let rawText: string;
  if (typeof g.Deno?.readTextFile === "function") {
    try {
      rawText = await g.Deno.readTextFile(filePath);
    } catch (err) {
      fail("E-TYPE", `connectFromEnv() could not read CHDF_SNAPSHOT ${JSON.stringify(filePath)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (typeof g.Bun?.file === "function") {
    try {
      const f = g.Bun.file(filePath);
      if (typeof f?.text !== "function") {
        fail("E-CAPABILITY", `connectFromEnv() cannot read CHDF_SNAPSHOT ${JSON.stringify(filePath)} in this runtime.`);
      }
      rawText = await f.text();
    } catch (err) {
      if (err instanceof ChdfError) throw err;
      fail("E-TYPE", `connectFromEnv() could not read CHDF_SNAPSHOT ${JSON.stringify(filePath)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (typeof g.process?.getBuiltinModule === "function") {
    const fsPromises = g.process.getBuiltinModule("node:fs/promises") as
      | { readonly readFile?: (path: string, encoding: string) => Promise<string> }
      | undefined;
    if (typeof fsPromises?.readFile !== "function") {
      fail("E-CAPABILITY", `connectFromEnv() cannot read CHDF_SNAPSHOT ${JSON.stringify(filePath)} in this runtime.`, {
        suggestion: "Load the snapshot JSON yourself and pass { snapshot } to connectFromEnv() or connect().",
      });
    }
    try {
      rawText = await fsPromises.readFile(filePath, "utf8");
    } catch (err) {
      fail("E-TYPE", `connectFromEnv() could not read CHDF_SNAPSHOT ${JSON.stringify(filePath)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    fail("E-CAPABILITY", `connectFromEnv() cannot read CHDF_SNAPSHOT ${JSON.stringify(filePath)} in this runtime.`, {
      suggestion: "Load the snapshot JSON yourself and pass { snapshot } to connectFromEnv() or connect().",
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    fail("E-TYPE", `connectFromEnv() could not parse CHDF_SNAPSHOT ${JSON.stringify(filePath)} as JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as { tables?: unknown }).tables)) {
    fail("E-TYPE", `CHDF_SNAPSHOT ${JSON.stringify(filePath)} is not a valid CatalogSnapshot JSON file.`);
  }
  return parsed as CatalogSnapshot;
}

/**
 * Connect using `CHDF_*` environment variables (`CHDF_URL`, `CHDF_USER`, `CHDF_PASSWORD`,
 * `CHDF_KEY`, `CHDF_TOKEN`, `CHDF_DATABASE`, `CHDF_SNAPSHOT`) with optional overrides (decisions 0186, 0217).
 * Async (L10) and runtime-neutral (zero `node:*` imports).
 */
export async function connectFromEnvImpl(options?: unknown): Promise<Connection> {
  const opts = (options === undefined ? {} : given(options, "connectFromEnv", "url", ...CONNECT_URL_OPT_KEYS)) as ConnectFromEnvOptions;
  const envUrl = readAmbientEnv("CHDF_URL")?.trim();
  const url = opts.url !== undefined ? opts.url : envUrl && envUrl.length > 0 ? envUrl : undefined;
  if (url === undefined || (typeof url === "string" && url.trim().length === 0)) {
    fail("E-TYPE", "connectFromEnv() requires CHDF_URL or options.url.", {
      suggestion: 'Set CHDF_URL (e.g. CHDF_URL="http://localhost:8123") or pass { url }.',
    });
  }
  let auth: Auth | undefined = opts.auth;
  if (auth === undefined) {
    const envToken = readAmbientEnv("CHDF_TOKEN");
    const envKey = readAmbientEnv("CHDF_KEY");
    const envUser = readAmbientEnv("CHDF_USER");
    const envPassword = readAmbientEnv("CHDF_PASSWORD");
    if (envToken && envToken.length > 0) {
      auth = { token: envToken };
    } else if (envKey && envKey.length > 0) {
      auth = { headers: { user: envUser && envUser.length > 0 ? envUser : "default", key: envKey } };
    } else if ((envUser && envUser.length > 0) || (envPassword && envPassword.length > 0)) {
      auth = { user: envUser && envUser.length > 0 ? envUser : "default", password: envPassword ?? "" };
    }
  }
  let database: string | undefined = opts.database;
  let databases: readonly string[] | undefined = opts.databases;
  if (database === undefined && databases === undefined) {
    const envDatabase = readAmbientEnv("CHDF_DATABASE")?.trim();
    if (envDatabase && envDatabase.length > 0) {
      const list = [...new Set(envDatabase.split(",").map((s) => s.trim()).filter(Boolean))];
      if (list.length === 1) {
        database = list[0];
      } else if (list.length > 1) {
        for (const dbName of list) validateDatabaseName(dbName, "connectFromEnv(CHDF_DATABASE)");
        databases = list;
      }
    }
  }
  let snapshot: ConnectFromEnvOptions["snapshot"] = opts.snapshot;
  if (snapshot === undefined) {
    const envSnapshot = readAmbientEnv("CHDF_SNAPSHOT")?.trim();
    if (envSnapshot && envSnapshot.length > 0) {
      snapshot = await readAmbientSnapshotFile(envSnapshot);
    }
  }
  return connectImpl({
    ...opts,
    url,
    ...(auth !== undefined ? { auth } : {}),
    ...(database !== undefined ? { database } : {}),
    ...(databases !== undefined ? { databases } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
  });
}

/** @internal Synchronous mock connection factory for coverage/builder probes (zero I/O, L10). */
export function syncMockConnection(snapshot: CatalogSnapshot): Connection {
  const transport: Transport = Object.freeze({
    kind: "mock" as const,
    probe: async () => ({ capabilities: defaultCapabilities(), catalog: snapshot }),
    execute: async () => fail("E-OFFLINE", "syncMockConnection does not execute queries."),
  });
  return buildConnection(snapshot, defaultCapabilities(), transport);
}
