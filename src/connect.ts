// Live connection, catalog loading, dynamic/view/inline/query sources, and execution (spec §4.1, §5.5, §9).

import type {
  Capabilities,
  Catalog,
  CatalogSnapshot,
  Codec,
  CompiledQuery,
  ConnectOptions,
  Connection,
  DoctorReport,
  Estimate,
  ExecOptions,
  Ledger,
  OverflowMode,
  ResultColumn,
  ResultMeta,
  RoleOverlay,
  Table as ResultTable,
  Transport,
} from "../spec/contracts.ts";
import { catalog as buildCatalog, specOf, versionOf } from "./catalog.ts";
import { paramName } from "./classify.ts";
import { getArrowCodec } from "./codec.ts";
import { fail, notYet } from "./errors.ts";
import { lawText } from "./evidence.ts";
import { Ex, lit, row, type Node } from "./expr.ts";
import { Fr, Table, UnopenedTable, attachFrame, proofOf, sourceFrame, type FrameExecutor } from "./frame.ts";
import type { PlanNode } from "./plan.ts";
import { buildDoctorReport, defaultCapabilities } from "./probe.ts";
import { SLICE, WITH_META, type TableImpl } from "./result.ts";
import { walkExpr } from "./rewrite.ts";
import { decodeRowBinary, decodeRowBinaryRaw, parseDtype } from "./rowbinary.ts";
import { userName, type Col, type Compiled, type CompiledCheck } from "./sql.ts";
import { takes } from "./takes.ts";
import { Scheduler, concatBytes, createDirectTransport, responseMeta } from "./transport.ts";
import { t, type RType, type TypeSpecImpl } from "./types.ts";
import { canonical } from "./value.ts";
import { instantWire, civilDate } from "./wire.ts";

let nextQuerySeq = 1;
const makeQueryId = (): string => `chdf-${Date.now().toString(36)}-${(nextQuerySeq++).toString(36)}`;

async function readAllBatches(batches: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of batches) chunks.push(chunk);
  return concatBytes(chunks);
}

/** Escape a single ClickHouse SQL string literal inside a Tuple parameter value. */
const tupleString = (s: string): string =>
  `'${s.replace(/[\\\t\n\r\0\b\f']/g, (c) => ({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r", "\0": "\\0", "\b": "\\b", "\f": "\\f", "'": "\\'" })[c]!)}'`;

/** Format one cell of an `inline` table row inside `Array(Tuple(...))` using strict canonical validation (L8, S23). */
function formatInlineCell(value: unknown, rt: RType, colName: string): string {
  if (value === null || value === undefined) {
    if (!rt.nullable) fail("E-TYPE", `Inline column ${JSON.stringify(colName)} (${rt.text}) is not Nullable.`);
    return "NULL";
  }
  const canon = canonical(value, rt, `inline column ${JSON.stringify(colName)}`);
  if (canon === null) return "NULL";
  if (Array.isArray(canon)) {
    const itemRt = rt.item ?? t.String.rt;
    return `[${canon.map((el) => formatInlineCell(el, itemRt, colName)).join(",")}]`;
  }
  if (rt.kind === "int" || rt.kind === "float" || rt.kind === "decimal" || rt.kind === "bool") {
    return String(canon);
  }
  if (rt.kind === "time") {
    return tupleString(instantWire(BigInt(canon), rt.precision ?? 0));
  }
  if (rt.kind === "date") {
    return tupleString(civilDate(BigInt(canon)).text);
  }
  return tupleString(String(canon));
}

/** Infer a literal Node for one argument of `connection.view(name, args)`. */
function viewArgNode(key: string, value: unknown): ReturnType<typeof lit> {
  if (value instanceof Ex) return row(value, `view argument ${JSON.stringify(key)}`).node;
  if (typeof value === "boolean") return lit(value, t.Bool.rt);
  if (typeof value === "bigint") return lit(value, t.Int64.rt);
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? lit(value, t.Int64.rt) : lit(value, t.Float64.rt);
  }
  if (typeof value === "string") return lit(value, t.String.rt);
  if (value instanceof Date) return lit(value, t.DateTime64(3, "UTC").rt);
  if (value === null) fail("E-TYPE", `view argument ${JSON.stringify(key)} cannot be null without a typed expression.`);
  return fail("E-TYPE", `Unsupported value for view argument ${JSON.stringify(key)}.`);
}

/** Run one internal metadata or check SQL query through a Transport and decode RowBinaryWithNamesAndTypes. */
async function runMetadataQuery(
  transport: Transport,
  sql: string,
  params: readonly { readonly name: string; readonly type: string; readonly value: unknown }[] = [],
  signal?: AbortSignal,
  settings: readonly (readonly [string, string])[] = [],
) {
  const query: CompiledQuery = {
    planHash: "meta",
    irVersion: "0.5.0",
    compilerVersion: "0.0.0",
    sql,
    wireSql: `${sql} FORMAT RowBinaryWithNamesAndTypes`,
    codec: "row_binary",
    params: params as CompiledQuery["params"],
    unbound: [],
    settings,
    opaque: [],
    map: [],
    relative: [],
    checks: [],
    ledger: { laws: [], entries: [] },
  };
  const res = await transport.execute({ queryId: makeQueryId(), query, small: true, ...(signal ? { signal } : {}) });
  return decodeRowBinaryRaw(await readAllBatches(res.batches));
}

/** Compile a frame for terminal execution: reject missing required params and omit unbound optional params (S26, §10). */
function compileForExec(frame: Fr, codec: Codec, nowIso: string, rewrites = true): Compiled {
  let cur = frame;
  let compiled = cur.sql({ codec, now: nowIso, rewrites });
  const missingReq = compiled.unbound.filter((p) => p.required);
  if (missingReq.length) {
    fail("E-UNBOUND", `Required parameter${missingReq.length > 1 ? "s" : ""} not bound: ${missingReq.map((p) => p.name).join(", ")} (S26).`);
  }
  const unboundOpt = compiled.unbound.filter((p) => !p.required);
  if (unboundOpt.length) {
    const omit: Record<string, undefined> = {};
    for (const p of unboundOpt) omit[p.name] = undefined;
    cur = cur.bind(omit);
    compiled = cur.sql({ codec, now: nowIso, rewrites });
  }
  return compiled;
}

/** Execute pending runtime law / join validation checks (§8.3, §8.4, decision 0049), throwing E-LAW on violation. */
async function runChecks(transport: Transport, checks: readonly CompiledCheck[], signal?: AbortSignal): Promise<void> {
  for (const chk of checks) {
    const res = await runMetadataQuery(transport, chk.sql, chk.params, signal);
    const bad = res.rows > 0 ? BigInt(res.columns[0]!.readValue(0) as bigint | number) : 0n;
    if (bad > 0n) {
      fail("E-LAW", `Runtime check failed: data violates ${lawText(chk.law)}.`);
    }
  }
}

/** Strip `pending` from checked laws after runtime checks pass (§8.3). */
function resolveLedger(ledger: Ledger): Ledger {
  if (!ledger.laws.some((l) => l.pending)) return ledger;
  return Object.freeze({
    laws: Object.freeze(
      ledger.laws.map((l) => {
        if (!l.pending) return l;
        const { pending: _p, ...rest } = l;
        return Object.freeze(rest);
      }),
    ),
    entries: ledger.entries,
  });
}

const exprIsApprox = (root: Node, approxInput: ReadonlySet<string>): boolean =>
  walkExpr(root, (n) => ((n as Node).kind === "agg" && (n as Extract<Node, { kind: "agg" }>).options.approx === true) || (n.kind === "col" && approxInput.has(n.name!)));

function approximateColumns(frame: Fr): readonly string[] {
  const walk = (node: PlanNode): Set<string> => {
    if (node.kind === "aggregate") {
      const prev = walk(node.source);
      return new Set([...node.keys, ...node.measures].filter(([, e]) => exprIsApprox(e, prev)).map(([n]) => n));
    }
    if (node.kind === "project") {
      const prev = walk(node.source);
      if (node.mode !== "assign") return new Set(node.exprs.filter(([, e]) => exprIsApprox(e, prev)).map(([n]) => n));
      const out = new Set(prev);
      for (const [name, expr] of node.exprs) if (exprIsApprox(expr, prev)) out.add(name); else out.delete(name);
      return out;
    }
    if (node.kind === "drop") { const out = walk(node.source); for (const n of node.names) out.delete(n); return out; }
    if (node.kind === "rename") { const m = new Map(node.pairs); return new Set([...walk(node.source)].map((n) => m.get(n) ?? n)); }
    if (node.kind === "join" || node.kind === "asofJoin") {
      const out = new Set(walk(node.left));
      for (const n of walk(node.right)) if (!node.on.includes(n)) { out.add(n); out.add(`${n}${node.rightSuffix}`); }
      return out;
    }
    if (node.kind === "union") return new Set(node.inputs.flatMap((inp) => [...walk(inp)]));
    return "source" in node ? walk(node.source) : new Set();
  };
  const approx = walk(frame.node);
  if (!approx.size) return Object.freeze([]);
  return Object.freeze(frame.cols.length ? frame.cols.map((c) => c.name).filter((n) => approx.has(n)) : [...approx]);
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
  const list = frame.cols
    .filter((c) => c.rt.kind !== "any" && c.rt.kind !== "opaque")
    .map((c) => {
      const typeText = c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text;
      return { name: c.name, typeText, dtype: parseDtype(typeText) };
    });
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
    const obj = v as Record<string, unknown>;
    if ("unscaled" in obj && "scale" in obj) return `dec:${String(obj["unscaled"])}/${String(obj["scale"])}`;
    if ("ticks" in obj && "precision" in obj) return `ts:${String(obj["ticks"])}/${String(obj["precision"])}`;
    if ("days" in obj && typeof obj["days"] === "number") return `d:${obj["days"]}`;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${cellKey(obj[k])}`).join(",")}}`;
  }
  return String(v);
}

function tablesEqual(a: ResultTable, b: ResultTable, ordered: boolean): boolean {
  if (a.numRows !== b.numRows || a.columns.length !== b.columns.length) return false;
  for (let i = 0; i < a.columns.length; i++) {
    if (a.columns[i]!.name !== b.columns[i]!.name || a.columns[i]!.typeText !== b.columns[i]!.typeText) return false;
  }
  const colsA = a.columns.map((c) => a.col(c.name as never));
  const colsB = b.columns.map((c) => b.col(c.name as never));
  const rowStr = (cols: readonly { get(r: number): unknown }[], r: number) => cols.map((c) => cellKey(c.get(r))).join("\u001f");
  if (ordered) {
    for (let r = 0; r < a.numRows; r++) {
      if (rowStr(colsA, r) !== rowStr(colsB, r)) return false;
    }
    return true;
  }
  const rowsA = Array.from({ length: a.numRows }, (_, r) => rowStr(colsA, r)).sort();
  const rowsB = Array.from({ length: b.numRows }, (_, r) => rowStr(colsB, r)).sort();
  for (let r = 0; r < rowsA.length; r++) if (rowsA[r] !== rowsB[r]) return false;
  return true;
}

/** Render a human-readable table for `show()`, highlighting any non-complete result prominently (§9.5). */
function formatTableForShow(table: ResultTable): string {
  const lines: string[] = [];
  if (table.meta.complete === false) {
    lines.push(`WARNING: INCOMPLETE RESULT — truncated at ${table.numRows} row${table.numRows === 1 ? "" : "s"} (more rows exist; reason: limit).`);
  } else if (table.meta.complete === "unknown") {
    const modes = table.meta.incomplete?.reason === "overflow" ? table.meta.incomplete.modes.join(", ") : "unknown";
    lines.push(`WARNING: COMPLETENESS UNKNOWN — server overflow mode(s) [${modes}] may have truncated this result.`);
  }
  const headers = table.columns.map((c) => c.name);
  const cols = table.columns.map((c) => table.col(c.name as never));
  const fmt = (v: unknown): string => {
    if (v === null) return "NULL";
    if (typeof v === "object" && v !== null) {
      if ("toISOString" in v && typeof (v as { toISOString: unknown }).toISOString === "function") return (v as { toISOString(): string }).toISOString();
      if ("toString" in v && v.toString !== Object.prototype.toString) return String(v);
      return JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
    }
    return String(v);
  };
  const grid: string[][] = [headers];
  for (let r = 0; r < table.numRows; r++) grid.push(cols.map((c) => fmt(c.get(r))));
  const widths = headers.map((_, ci) => Math.max(...grid.map((row) => row[ci]!.length)));
  const renderRow = (row: readonly string[]) => row.map((cell, ci) => cell.padEnd(widths[ci]!)).join(" | ");
  lines.push(renderRow(headers));
  lines.push(widths.map((w) => "-".repeat(w)).join("-+-"));
  for (let r = 1; r < grid.length; r++) lines.push(renderRow(grid[r]!));
  if (table.numRows === 0) lines.push("(0 rows)");
  return lines.join("\n");
}

/** Pull a lightweight CatalogSnapshot from ClickHouse system.tables + system.columns for the given databases. */
async function introspectSnapshot(transport: Transport, capabilities: Capabilities, databases?: readonly string[], signal?: AbortSignal): Promise<CatalogSnapshot> {
  let targetDbs = databases && databases.length ? [...databases] : [];
  if (!targetDbs.length) {
    const dbRes = await runMetadataQuery(transport, "SELECT currentDatabase() AS db", [], signal);
    const cur = dbRes.rows > 0 ? String(dbRes.columns[0]!.readValue(0)) : "default";
    targetDbs = [cur];
  }

  const tablesRes = await runMetadataQuery(
    transport,
    "SELECT database, name, engine, comment, sorting_key, primary_key, partition_key, sampling_key, toString(ifNull(total_rows, 0)) AS rows, toString(ifNull(total_bytes, 0)) AS bytes " +
      "FROM system.tables WHERE database IN {dbs:Array(String)} AND NOT is_temporary AND NOT startsWith(name, '.inner') AND NOT startsWith(name, '.tmp.inner') ORDER BY database, name",
    [{ name: "dbs", type: "Array(String)", value: targetDbs }],
    signal,
  );
  const colsRes = await runMetadataQuery(
    transport,
    "SELECT database, table, name, toUInt32(position) AS position, type, comment, default_kind, is_in_sorting_key, is_in_primary_key, is_in_partition_key, is_in_sampling_key " +
      "FROM system.columns WHERE database IN {dbs:Array(String)} ORDER BY database, table, position",
    [{ name: "dbs", type: "Array(String)", value: targetDbs }],
    signal,
  );

  const strAt = (res: Awaited<ReturnType<typeof runMetadataQuery>>, c: number, r: number): string => String(res.columns[c]!.readValue(r));
  const numAt = (res: Awaited<ReturnType<typeof runMetadataQuery>>, c: number, r: number): number => Number(res.columns[c]!.readValue(r));
  const colsByTable = new Map<string, CatalogSnapshot["tables"][number]["columns"][number][]>();
  for (let r = 0; r < colsRes.rows; r++) {
    const db = strAt(colsRes, 0, r), tbl = strAt(colsRes, 1, r), colName = strAt(colsRes, 2, r), pos = numAt(colsRes, 3, r);
    const typeStr = strAt(colsRes, 4, r), comment = strAt(colsRes, 5, r), defaultKind = strAt(colsRes, 6, r);
    const parsed = parseDtype(typeStr);
    let spec: ReturnType<typeof specOf> | undefined;
    try { spec = specOf(parsed); } catch { spec = undefined; }
    const closedList = spec && (spec.rt.kind === "enum" || spec.rt.kind === "bool") && spec.rt.labels
      ? { standing: "closed" as const, sources: ["type" as const], values: spec.rt.labels.map((v) => ({ value: v })) }
      : undefined;
    const key = `${db}\0${tbl}`;
    let list = colsByTable.get(key);
    if (!list) colsByTable.set(key, (list = []));
    list.push({
      name: colName,
      position: pos,
      typeText: spec ? spec.text : typeStr,
      dtype: spec ? parsed : ({ kind: "opaque", text: typeStr } as const),
      ...(comment ? { comment } : {}),
      ...(defaultKind === "DEFAULT" || defaultKind === "MATERIALIZED" || defaultKind === "ALIAS" ? { defaultKind } : {}),
      keys: { sorting: numAt(colsRes, 7, r) !== 0, primary: numAt(colsRes, 8, r) !== 0, partition: numAt(colsRes, 9, r) !== 0, sampling: numAt(colsRes, 10, r) !== 0 },
      domain: closedList ? { list: closedList } : {},
    });
  }

  const tables: CatalogSnapshot["tables"][number][] = [];
  for (let r = 0; r < tablesRes.rows; r++) {
    const db = strAt(tablesRes, 0, r), tbl = strAt(tablesRes, 1, r), engine = strAt(tablesRes, 2, r), comment = strAt(tablesRes, 3, r);
    const partitionKey = strAt(tablesRes, 6, r), samplingKey = strAt(tablesRes, 7, r);
    const columns = colsByTable.get(`${db}\0${tbl}`) ?? [];
    if (!columns.length) continue;
    tables.push({
      database: db,
      table: tbl,
      engine,
      ...(comment ? { comment } : {}),
      sortingKey: strAt(tablesRes, 4, r).split(",").map((s) => s.trim()).filter(Boolean),
      primaryKey: strAt(tablesRes, 5, r).split(",").map((s) => s.trim()).filter(Boolean),
      ...(partitionKey ? { partitionKey } : {}),
      ...(samplingKey ? { samplingKey } : {}),
      rows: strAt(tablesRes, 8, r),
      bytes: strAt(tablesRes, 9, r),
      columns,
      constraints: [],
      roles: { inferred: {}, annotated: {} },
    });
  }

  return {
    snapshotVersion: "0.5",
    serverVersion: capabilities.serverVersion,
    pulledAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    catalogVersion: versionOf(tables),
    tables,
    dictionaries: [],
  };
}

/** Build a frozen `Connection` over a catalog snapshot, capabilities, and transport. */
export function buildConnection(
  snapshot: CatalogSnapshot,
  capabilities: Capabilities,
  transport: Transport,
  options: { readonly roles?: readonly RoleOverlay[]; readonly concurrency?: number; readonly databases?: readonly string[]; readonly now?: () => string } = {},
): Connection {
  const scheduler = new Scheduler(options.concurrency ?? 4);
  const schemaCache = new Map<string, readonly ResultColumn[]>();
  const nowClock = options.now ?? (() => new Date().toISOString());
  let disconnected = false;
  let inlineSeq = 0;

  const checkConnected = (): void => {
    if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
  };

  const truncatingModes = (): readonly OverflowMode[] =>
    capabilities.overflow.filter((o) => o.canTruncate).map((o) => o.mode);

  const activeCodec = (): Codec =>
    getArrowCodec() && capabilities.codec !== "row_binary" ? capabilities.codec : "row_binary";

  /** Shared execution path for `collect`, `head`, and `show` (L6, §9.4, §9.5, §9.6). */
  const makeMetaShared = (
    queryId: string,
    f: Fr,
    c: Compiled,
    wireInfo?: ReturnType<typeof responseMeta.get>,
    checkOverflow = true,
  ): ResultMeta => {
    const badModes = checkOverflow ? truncatingModes() : [];
    return {
      queryId,
      planHash: c.planHash,
      complete: badModes.length ? "unknown" : true,
      ...(badModes.length ? { incomplete: { reason: "overflow" as const, modes: Object.freeze(badModes) } } : {}),
      order: proofOf(f).totalOrder ? "total" : "arbitrary",
      approximate: approximateColumns(f),
      ...(c.asOf ? { asOf: c.asOf } : {}),
      cache: "none",
      advice: f.advise(),
      ...(wireInfo?.summary ? { stats: { source: "server" as const, ...wireInfo.summary } } : {}),
      ledger: resolveLedger(c.ledger),
    };
  };

  const verifyRowCount = (response: Awaited<ReturnType<Transport["execute"]>>, numRows: number): void => {
    const wireInfo = responseMeta.get(response);
    if (wireInfo?.expectedRows !== null && wireInfo?.expectedRows !== undefined && numRows !== wireInfo.expectedRows) {
      fail("E-STREAM-TRUNCATED", `Row count mismatch: received ${numRows} rows, server reported ${wireInfo.expectedRows} (§9.4).`);
    }
  };

  const decodeVerified = (
    response: Awaited<ReturnType<Transport["execute"]>>,
    bytes: Uint8Array,
    meta: ResultMeta,
    expectedCols?: readonly ResultColumn[],
  ): ResultTable => {
    const arrow = getArrowCodec();
    const decoded =
      response.codec !== "row_binary" && response.codec !== "json_compact" && arrow
        ? arrow.decode(bytes, meta, expectedCols)
        : decodeRowBinary(bytes, meta, expectedCols);
    verifyRowCount(response, decoded.numRows);
    return decoded;
  };

  const nonNeg = (v: unknown, what: string): number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fail("E-TYPE", `${what}, got ${String(v)}.`);

  async function executeCollect(
    frame: Fr,
    execOptions: (ExecOptions & { readonly maxRows?: number }) | undefined,
    smallHint = false,
  ): Promise<ResultTable> {
    checkConnected();
    const maxRows = execOptions?.maxRows !== undefined ? nonNeg(execOptions.maxRows, "maxRows must be a non-negative integer") : undefined;

    const codec = activeCodec();
    const nowIso = nowClock();
    const compiled = compileForExec(frame, codec, nowIso);
    const probeCompiled = maxRows !== undefined ? compileForExec(frame.limit(maxRows + 1), codec, nowIso) : compiled;

    const queryId = makeQueryId();
    const useFramed = execOptions?.onProgress !== undefined && capabilities.framedResponses;
    const execQuery: CompiledQuery = useFramed
      ? { ...probeCompiled, settings: [...probeCompiled.settings, ["framing_output_format", "JSONEachPacketBase64"]] } as unknown as CompiledQuery
      : (probeCompiled as unknown as CompiledQuery);

    const dedupKey = execOptions?.onProgress || execOptions?.verify
      ? undefined
      : `${compiled.planHash}:${codec}:${maxRows ?? "all"}:${JSON.stringify(compiled.params)}`;

    const runOne = async (query: CompiledQuery, signal: AbortSignal, runCompiledChecks: boolean, small: boolean): Promise<ResultTable> => {
      if (runCompiledChecks) await runChecks(transport, compiled.checks, signal);
      const startMs = Date.now();
      const response = await transport.execute({ queryId, query, small, signal });

      let serverProgressSeen = false;
      const progressTask =
        execOptions?.onProgress && response.progress
          ? (async () => {
              for await (const p of response.progress!) {
                serverProgressSeen = true;
                execOptions.onProgress!(p);
              }
            })()
          : undefined;

      const bytes = await readAllBatches(response.batches);
      if (progressTask) await progressTask;

      const meta = makeMetaShared(queryId, frame, compiled, responseMeta.get(response));
      const decoded = decodeVerified(response, bytes, meta, expectedColumnsOf(frame));

      let result = decoded;
      if (maxRows !== undefined && decoded.numRows > maxRows) {
        result = (decoded as unknown as TableImpl)[SLICE](maxRows, {
          complete: false,
          incomplete: Object.freeze({ reason: "limit" as const }),
        }) as unknown as ResultTable;
      }

      if (execOptions?.onProgress && !serverProgressSeen) {
        execOptions.onProgress(Object.freeze({
          source: "client",
          elapsedMs: Date.now() - startMs,
          rowsReceived: result.numRows,
        }));
      }
      return result;
    };

    const { value: decoded, deduped } = await scheduler.run(
      async (signal) => {
        const primary = await runOne(execQuery, signal, true, smallHint || codec === "row_binary");
        if (execOptions?.verify === "differential") {
          const unrewrittenFrame = maxRows !== undefined ? frame.limit(maxRows + 1) : frame;
          const unrewritten = compileForExec(unrewrittenFrame, codec, nowIso, false);
          const baseline = await runOne(unrewritten as unknown as CompiledQuery, signal, false, smallHint || codec === "row_binary");
          if (!tablesEqual(primary, baseline, primary.meta.order === "total")) {
            fail("E-INTERNAL", "Differential verification failed: rewritten and unrewritten queries returned different results (L3).");
          }
        }
        return primary;
      },
      { key: dedupKey, slot: execOptions?.slot, signal: execOptions?.signal },
    );

    if (deduped && decoded.meta.cache !== "inflight" && WITH_META in (decoded as unknown as Record<symbol, unknown>)) {
      return (decoded as unknown as TableImpl)[WITH_META]({ cache: "inflight" }) as unknown as ResultTable;
    }
    return decoded;
  }

  async function executeHead(frame: Fr, rawN: unknown, execOptions?: ExecOptions): Promise<ResultTable> {
    const n = nonNeg(rawN === undefined ? 10 : rawN, "head() takes a non-negative integer");
    return executeCollect(frame, { ...execOptions, maxRows: n }, n <= 1000);
  }

  async function executeScalar(frame: Fr, column: unknown, execOptions?: ExecOptions): Promise<unknown> {
    checkConnected();
    if (column !== undefined && typeof column !== "string") {
      fail("E-TYPE", `scalar() takes a column name string, not ${typeof column}.`);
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
    const compiled = compileForExec(frame.limit(1), "row_binary", nowClock());
    const { value } = await scheduler.run(
      async (signal) => {
        await runChecks(transport, compiled.checks, signal);
        const queryId = makeQueryId();
        const response = await transport.execute({ queryId, query: compiled as unknown as CompiledQuery, small: true, signal });
        const bytes = await readAllBatches(response.batches);
        const table = decodeRowBinary(bytes, makeMetaShared(queryId, frame, compiled, undefined, false), expectedColumnsOf(frame));
        verifyRowCount(response, table.numRows);
        if (column === undefined && table.columns.length !== 1) {
          fail("E-TYPE", `scalar() requires a single-column result or an explicit column name (result has ${table.columns.length} columns).`);
        }
        const target = column !== undefined ? table.col(column as never) : table.col(table.columns[0]!.name as never);
        return table.numRows === 0 ? null : target.get(0);
      },
      { slot: execOptions?.slot, signal: execOptions?.signal },
    );
    return value;
  }

  function executeStream(frame: Fr, execOptions?: ExecOptions): AsyncIterableIterator<ResultTable> {
    checkConnected();
    const arrow = getArrowCodec();
    const codec = activeCodec();
    const expectedCols = expectedColumnsOf(frame);

    return (async function* (): AsyncIterableIterator<ResultTable> {
      checkConnected();
      const compiled = compileForExec(frame, codec, nowClock());
      const lease = await scheduler.acquire({ slot: execOptions?.slot, signal: execOptions?.signal });
      try {
        await runChecks(transport, compiled.checks, lease.signal);
        const queryId = makeQueryId();
        const startMs = Date.now();
        const response = await transport.execute({ queryId, query: compiled as unknown as CompiledQuery, small: codec === "row_binary", signal: lease.signal });
        const meta = makeMetaShared(queryId, frame, compiled);

        if (response.codec !== "row_binary" && response.codec !== "json_compact" && arrow?.createBatchDecoder) {
          const decoder = arrow.createBatchDecoder(meta, expectedCols);
          let rowsReceived = 0;
          for await (const chunk of response.batches) {
            for (const batchTable of decoder.push(chunk)) {
              rowsReceived += batchTable.numRows;
              execOptions?.onProgress?.(Object.freeze({ source: "client", elapsedMs: Date.now() - startMs, rowsReceived }));
              if (batchTable.numRows > 0) yield batchTable;
            }
          }
          decoder.finish();
          return;
        }

        const table = decodeVerified(response, await readAllBatches(response.batches), meta, expectedCols);
        execOptions?.onProgress?.(Object.freeze({ source: "client", elapsedMs: Date.now() - startMs, rowsReceived: table.numRows }));
        if (table.numRows > 0) yield table;
      } finally {
        lease.release();
      }
    })();
  }

  async function executeSchema(frame: Fr, execOptions?: ExecOptions): Promise<readonly ResultColumn[]> {
    checkConnected();
    const compiled = compileForExec(frame, "row_binary", nowClock());
    const cached = schemaCache.get(compiled.planHash);
    if (cached) return cached;
    const { value } = await scheduler.run(
      async (signal) => {
        const res = await runMetadataQuery(transport, `DESCRIBE (${compiled.sql})`, compiled.params, signal);
        const cols: ResultColumn[] = [];
        for (let r = 0; r < res.rows; r++) {
          const name = String(res.columns[0]!.readValue(r));
          const typeText = String(res.columns[1]!.readValue(r));
          cols.push(Object.freeze({ name, typeText, dtype: parseDtype(typeText) }));
        }
        return Object.freeze(cols);
      },
      { key: `schema:${compiled.planHash}`, slot: execOptions?.slot, signal: execOptions?.signal },
    );
    schemaCache.set(compiled.planHash, value);
    return value;
  }

  async function executeEstimate(frame: Fr, execOptions?: ExecOptions): Promise<Estimate> {
    checkConnected();
    const compiled = compileForExec(frame, "row_binary", nowClock());
    const sources = collectSources(frame.node);
    const { value } = await scheduler.run(
      async (signal) => {
        const res = await runMetadataQuery(transport, `EXPLAIN ESTIMATE ${compiled.sql}`, compiled.params, signal);
        let rows = 0n;
        let marks = 0n;
        let parts = 0;
        const estimated = new Set<string>();
        for (let r = 0; r < res.rows; r++) {
          estimated.add(`${String(res.columns[0]!.readValue(r))}.${String(res.columns[1]!.readValue(r))}`);
          parts += Number(res.columns[2]!.readValue(r));
          rows += BigInt(res.columns[3]!.readValue(r) as bigint | number);
          marks += BigInt(res.columns[4]!.readValue(r) as bigint | number);
        }
        return Object.freeze({ rows, marks, parts, unknown: Object.freeze(sources.filter((s) => !estimated.has(s))) });
      },
      { slot: execOptions?.slot, signal: execOptions?.signal },
    );
    return value;
  }

  async function executeExplain(frame: Fr, execOptions?: ExecOptions & { readonly indexes?: boolean }): Promise<string> {
    checkConnected();
    const compiled = compileForExec(frame, "row_binary", nowClock());
    const indexes = execOptions?.indexes === true;
    const extraSettings: [string, string][] = [...compiled.settings.map(([k, v]): [string, string] => [k, v])];
    const locked: string[] = [];
    if (indexes) {
      for (const settingName of ["use_query_condition_cache", "use_skip_indexes_on_data_read"]) {
        const st = capabilities.settings.find((s) => s.name === settingName);
        if (st?.changeable) extraSettings.push([settingName, "0"]);
        else if (st && st.value !== "0") locked.push(settingName);
      }
    }
    const { value } = await scheduler.run(
      async (signal) => {
        const res = await runMetadataQuery(transport, indexes ? `EXPLAIN indexes = 1 ${compiled.sql}` : `EXPLAIN ${compiled.sql}`, compiled.params, signal, extraSettings);
        const lines = Array.from({ length: res.rows }, (_, r) => String(res.columns[0]!.readValue(r)));
        const note = locked.length ? `-- Note: could not disable ${locked.join(", ")} (not changeable); index pruning output may reflect cache/skip-index state (§11.1).\n` : "";
        return `${note}${lines.join("\n")}`;
      },
      { slot: execOptions?.slot, signal: execOptions?.signal },
    );
    return value;
  }

  const exec: FrameExecutor = {
    collect: (frame, execOptions) => executeCollect(frame, execOptions, false),

    terminal(name: string, frame: Fr, args: readonly unknown[]): unknown {
      switch (name) {
        case "head":
          return executeHead(frame, args[0], args[1] as ExecOptions | undefined);
        case "show":
          return executeHead(frame, args[0], args[1] as ExecOptions | undefined).then((table) => {
            console.log(formatTableForShow(table));
            return table;
          });
        case "scalar":
          return executeScalar(frame, args[0], args[1] as ExecOptions | undefined);
        case "stream":
          return executeStream(frame, args[0] as ExecOptions | undefined);
        case "schema":
          return executeSchema(frame, args[0] as ExecOptions | undefined);
        case "estimate":
          return executeEstimate(frame, args[0] as ExecOptions | undefined);
        case "explain":
          return executeExplain(frame, args[0] as (ExecOptions & { readonly indexes?: boolean }) | undefined);
        case "toArrow": {
          checkConnected();
          const arrow = getArrowCodec();
          if (!arrow) notYet("Frame.toArrow()", 'Import "chdf/arrow" to enable ArrowStream encoding and decoding.');
          const execOptions = args[0] as ExecOptions | undefined;
          const codec = activeCodec();
          const compiled = compileForExec(frame, codec, nowClock());
          const queryId = makeQueryId();
          return scheduler
            .run(
              async (signal) => {
                await runChecks(transport, compiled.checks, signal);
                const response = await transport.execute({ queryId, query: compiled as unknown as CompiledQuery, small: codec === "row_binary", signal });
                const bytes = await readAllBatches(response.batches);
                if (response.codec !== "row_binary" && response.codec !== "json_compact") {
                  const bad = arrow.checkFraming(bytes);
                  if (bad) fail("E-STREAM-TRUNCATED", bad);
                  return bytes;
                }
                const tbl = decodeRowBinary(bytes, makeMetaShared(queryId, frame, compiled));
                verifyRowCount(response, tbl.numRows);
                return arrow.encode(tbl);
              },
              { slot: execOptions?.slot, signal: execOptions?.signal },
            )
            .then((r) => r.value);
        }
        default:
          return notYet(`Frame.${name}()`);
      }
    },
  };

  // Build underlying offline Catalog and attach our executor to every table and derived frame.
  const wrapCatalog = (baseCat: Catalog, roles?: readonly RoleOverlay[]): Connection => {
    const db = Object.create(null) as Record<string, Record<string, Table | UnopenedTable>>;
    const baseDb = baseCat.db as unknown as Record<string, Record<string, Table>>;
    for (const dbName of Object.keys(baseDb)) {
      const tblMap = Object.create(null) as Record<string, Table | UnopenedTable>;
      const srcTbls = baseDb[dbName]!;
      for (const tblName of Object.keys(srcTbls)) {
        const tFrame = srcTbls[tblName]!;
        tblMap[tblName] = new Table(tFrame.database, tFrame.table, tFrame.cols, exec);
      }
      db[dbName] = Object.freeze(tblMap);
    }
    const frozenDb = Object.freeze(db);

    const conn: Record<string, unknown> = {
      db: frozenDb,
      catalogVersion: baseCat.catalogVersion,
      capabilities,

      table: takes("table", 2, (database: unknown, tableName: unknown) => {
        const dbStr = userName(database, "A database");
        const tblStr = userName(tableName, "A table");
        const existing = dbStr in frozenDb ? frozenDb[dbStr]![tblStr] : undefined;
        if (existing) return existing;
        // Return a lazy UnopenedTable handle outside eager scope (§4.1).
        return new UnopenedTable(dbStr, tblStr, async () => {
          checkConnected();
          const pulled = await introspectSnapshot(transport, capabilities, [dbStr]);
          const found = pulled.tables.find((tb) => tb.database === dbStr && tb.table === tblStr);
          if (!found) fail("E-NAME", `Table ${dbStr}.${tblStr} was not found on the server.`);
          const subCat = buildCatalog(pulled) as Catalog;
          const opened = (subCat.db as unknown as Record<string, Record<string, Table>>)[dbStr]![tblStr]!;
          return new Table(opened.database, opened.table, opened.cols, exec);
        });
      }),

      frame: takes("frame", 1, (plan: unknown) => attachFrame((baseCat.frame as unknown as (p: unknown) => Fr)(plan), exec)),

      annotate: takes("annotate", 1, (overlays: unknown) => {
        const nextCat = (baseCat.annotate as (o: unknown) => Catalog)(overlays);
        return wrapCatalog(nextCat, [...(roles ?? []), ...((overlays as readonly RoleOverlay[]) ?? [])]);
      }),

      info: takes("info", 0, () => baseCat.info()),

      attach: takes("attach", 1, (frame: unknown) => {
        if (!(frame instanceof Fr)) fail("E-TYPE", "attach() takes a Frame.");
        return attachFrame(frame, exec);
      }),

      view: takes("view", 2, (rawName: unknown, rawArgs: unknown) => {
        if (typeof rawName !== "string" || !rawName) fail("E-TYPE", "view() takes a view name string.");
        if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) fail("E-TYPE", "view() takes a record of arguments.");
        const dot = rawName.indexOf(".");
        const defaultDb = options.databases?.[0] ?? Object.keys(frozenDb)[0] ?? "default";
        const database = userName(dot >= 0 ? rawName.slice(0, dot) : defaultDb, "A database");
        const name = userName(dot >= 0 ? rawName.slice(dot + 1) : rawName, "A view");
        const entries = Object.keys(rawArgs as Record<string, unknown>)
          .sort()
          .map((k) => {
            const pName = paramName(k);
            return Object.freeze([pName, viewArgNode(pName, (rawArgs as Record<string, unknown>)[k])] as const);
          });
        return sourceFrame({ kind: "view", database, name, args: Object.freeze(entries) }, [], new Map(), exec);
      }),

      query: takes("query", 1, (statement: unknown) => {
        if (!(statement instanceof Ex) || statement.node.kind !== "raw") {
          fail("E-TYPE", "query() takes a sql`...` fragment.", { suggestion: "Pass sql`SELECT ...`." });
        }
        return sourceFrame({ kind: "rawQuery", parts: statement.node.parts }, [], new Map(), exec);
      }),

      inline: takes("inline", 2, (rows: unknown, columns: unknown) => {
        if (!Array.isArray(rows)) fail("E-TYPE", "inline() takes an array of row objects.");
        if (columns === null || typeof columns !== "object" || Array.isArray(columns)) fail("E-TYPE", "inline() takes a column spec record.");
        const colEntries = Object.entries(columns as Record<string, TypeSpecImpl>);
        if (!colEntries.length) fail("E-TYPE", "inline() requires at least one column.");
        const cols: Col[] = [];
        const colPairs: (readonly [string, string])[] = [];
        for (const [colName, spec] of colEntries) {
          if (!spec || typeof spec !== "object" || !("rt" in spec)) fail("E-TYPE", `Inline column ${JSON.stringify(colName)} needs a type from t.`);
          const clean = userName(colName, "A column");
          cols.push(Object.freeze({ name: clean, rt: spec.rt }));
          colPairs.push(Object.freeze([clean, spec.text] as const));
        }
        const formattedRows = rows.map((r, idx) => {
          if (r === null || typeof r !== "object" || Array.isArray(r)) fail("E-TYPE", `Inline row ${idx} must be an object.`);
          const obj = r as Record<string, unknown>;
          return `(${cols.map((c) => formatInlineCell(obj[c.name], c.rt, c.name)).join(",")})`;
        });
        const pName = `inline_${inlineSeq++}`;
        const tupleArrayLiteral = `[${formattedRows.join(",")}]`;
        return sourceFrame(
          { kind: "inline", param: pName, columns: Object.freeze(colPairs) },
          cols,
          new Map([[pName, tupleArrayLiteral]]),
          exec,
        );
      }),

      observe: () => notYet("Connection.observe()"),

      doctor: takes("doctor", 0, (): DoctorReport => buildDoctorReport(capabilities)),

      disconnect: takes("disconnect", 0, async (): Promise<void> => {
        disconnected = true;
        scheduler.abortAll();
      }),
    };

    return Object.freeze(conn) as unknown as Connection;
  };

  const baseCat = buildCatalog(snapshot, options.roles ? { roles: options.roles } : undefined) as Catalog;
  return wrapCatalog(baseCat, options.roles);
}

/** Connect to a ClickHouse server, probe its capabilities, and return a `Connection` (§4.1, §9.1). */
export function connectImpl(options: unknown): Promise<Connection> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail("E-TYPE", "connect() takes an options record with { url }.");
  }
  const opts = options as ConnectOptions;
  const transport =
    opts.transport ??
    createDirectTransport({
      url: opts.url,
      ...(opts.auth ? { auth: opts.auth } : {}),
      ...(opts.idleTimeout ? { idleTimeout: opts.idleTimeout } : {}),
    });

  return (async () => {
    const probed = await transport.probe();
    const snapshot =
      opts.snapshot ??
      probed.catalog ??
      (await introspectSnapshot(transport, probed.capabilities, opts.databases));
    return buildConnection(snapshot, probed.capabilities, transport, {
      ...(opts.roles ? { roles: opts.roles } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      ...(opts.databases ? { databases: opts.databases } : {}),
    });
  })();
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
