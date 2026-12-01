// Live connection, catalog loading, dynamic/view/inline/query sources, and execution (spec §4.1, §5.5, §9).

import type {
  Auth,
  CacheKey,
  CanonicalText,
  Capabilities,
  Catalog,
  CatalogSnapshot,
  ChDtype,
  Codec,
  ColumnSummary,
  CompiledQuery,
  Completeness,
  ConnectOptions,
  Connection,
  DescribeOptions,
  DoctorReport,
  DomainValue,
  Estimate,
  ExecOptions,
  Ledger,
  OverflowMode,
  Profile,
  QueryBudget,
  ResultColumn,
  ResultMeta,
  RoleOverlay,
  Table as ResultTable,
  Transport,
  ValueItem,
  ValueList,
  ValuesOptions,
} from "../spec/contracts.ts";
import {
  DEFAULT_DISCOVERY_ROWS,
  MemoryCache,
  identityOfAuth,
  serializeCacheKey,
  validateBudget,
  validateCacheOptions,
} from "./cache.ts";
import { catalog as buildCatalog, specOf, versionOf } from "./catalog.ts";
import { paramName } from "./classify.ts";
import { getArrowCodec } from "./codec.ts";
import { inferRoles } from "./infer.ts";
import { ChdfError, fail, notYet } from "./errors.ts";
import { lawText } from "./evidence.ts";
import { Ex, Placeholder, lit, row, type Node } from "./expr.ts";
import { Fr, Table, UnopenedTable, attachFrame, boundFrame, cacheOf, proofOf, sourceFrame, type FrameExecutor } from "./frame.ts";
import type { PlanNode } from "./plan.ts";
import { OVERFLOW_SETTING_NAME, buildDoctorReport, defaultCapabilities } from "./probe.ts";
import { BYTE_SIZE, IS_DETACHED, SLICE, WITH_META, type TableImpl } from "./result.ts";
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
    "SELECT database, name, engine, comment, sorting_key, primary_key, partition_key, sampling_key, toString(ifNull(total_rows, 0)) AS rows, toString(ifNull(total_bytes, 0)) AS bytes, create_table_query " +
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
    const partitionKey = strAt(tablesRes, 6, r) || undefined, samplingKey = strAt(tablesRes, 7, r) || undefined;
    const definition = tablesRes.columns.length > 10 ? strAt(tablesRes, 10, r) : "";
    const columns = colsByTable.get(`${db}\0${tbl}`) ?? [];
    if (!columns.length) continue;
    const sortingKey = strAt(tablesRes, 4, r).split(",").map((s) => s.trim()).filter(Boolean);
    const primaryKey = strAt(tablesRes, 5, r).split(",").map((s) => s.trim()).filter(Boolean);
    const inferred = inferRoles(engine, sortingKey, partitionKey, columns, definition);
    tables.push({
      database: db,
      table: tbl,
      engine,
      ...(comment ? { comment } : {}),
      sortingKey,
      primaryKey,
      ...(partitionKey ? { partitionKey } : {}),
      ...(samplingKey ? { samplingKey } : {}),
      rows: strAt(tablesRes, 8, r),
      bytes: strAt(tablesRes, 9, r),
      columns,
      constraints: [],
      roles: { inferred, annotated: {} },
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

const quoteIdent = (name: string): string => `\`${name.replace(/`/g, "``")}\``;

/** Format a decoded JS cell value as canonical text for `Profile` min/max/top (§3.1 rule 3, §4.4). */
function canonicalTextValue(val: unknown): CanonicalText | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") return (Object.is(val, -0) ? "0" : String(val)) as CanonicalText;
  if (typeof val === "bigint" || typeof val === "boolean" || typeof val === "string") return String(val) as CanonicalText;
  if (val instanceof Uint8Array) return new TextDecoder().decode(val) as CanonicalText;
  if (Array.isArray(val)) return `[${val.map((v) => canonicalTextValue(v) ?? "null").join(",")}]` as CanonicalText;
  if (val instanceof Map) {
    return `{${[...val.entries()].map(([k, v]) => `${JSON.stringify(canonicalTextValue(k))}:${JSON.stringify(canonicalTextValue(v))}`).join(",")}}` as CanonicalText;
  }
  if (typeof val === "object") {
    if ("toISOString" in val && typeof (val as { toISOString: unknown }).toISOString === "function") {
      return (val as { toISOString(): string }).toISOString() as CanonicalText;
    }
    return String(val) as CanonicalText;
  }
  return String(val) as CanonicalText;
}

function unwrapDtype(d: ChDtype): ChDtype {
  let cur = d;
  while (cur.kind === "nullable" || cur.kind === "lowCardinality") cur = cur.inner;
  return cur;
}

const isOrderable = (d: ChDtype): boolean => {
  const k = unwrapDtype(d).kind;
  return k === "int" || k === "float" || k === "decimal" || k === "bool" || k === "string"
    || k === "date" || k === "datetime" || k === "datetime64" || k === "uuid" || k === "ipv4" || k === "ipv6";
};

const isNumeric = (d: ChDtype): boolean => {
  const k = unwrapDtype(d).kind;
  return k === "int" || k === "float" || k === "decimal";
};

function mergeSettings(
  base: readonly (readonly [string, string])[],
  extras: readonly (readonly [string, string])[],
): readonly (readonly [string, string])[] {
  if (!extras.length) return base;
  const map = new Map<string, string>(base);
  for (const [k, v] of extras) map.set(k, v);
  return Object.freeze([...map.entries()].map(([k, v]) => Object.freeze([k, v] as const)));
}

/** Override every changeable non-throw overflow mode that has a finite limit to `'throw'` (L6/overflow, §9.5). */
function overflowThrowSettings(capabilities: Capabilities, skipRead: boolean): [string, string][] {
  const out: [string, string][] = [];
  for (const ov of capabilities.overflow) {
    if (ov.value !== "throw" && ov.limit !== null && ov.changeable) {
      if (skipRead && (ov.mode === "read" || ov.mode === "read_leaf")) continue;
      out.push([OVERFLOW_SETTING_NAME[ov.mode], "throw"]);
    }
  }
  return out;
}

/** Translate `QueryBudget` limits into changeable ClickHouse server settings (§11.1). */
function budgetServerSettings(budget: QueryBudget, capabilities: Capabilities, isDiscoveryBounded: boolean): [string, string][] {
  if (isDiscoveryBounded) return [];
  const canChange = (name: string): boolean => capabilities.settings.some((s) => s.name === name && s.changeable);
  const out: [string, string][] = [];
  if (budget.maxScanRows !== undefined) {
    if (canChange("max_rows_to_read")) out.push(["max_rows_to_read", String(budget.maxScanRows)]);
    if (canChange("read_overflow_mode")) out.push(["read_overflow_mode", "throw"]);
  }
  if (budget.maxScanBytes !== undefined) {
    if (canChange("max_bytes_to_read")) out.push(["max_bytes_to_read", String(budget.maxScanBytes)]);
    if (canChange("read_overflow_mode")) out.push(["read_overflow_mode", "throw"]);
  }
  if (budget.maxSeconds !== undefined) {
    if (canChange("max_execution_time")) out.push(["max_execution_time", String(budget.maxSeconds)]);
    if (canChange("timeout_overflow_mode")) out.push(["timeout_overflow_mode", "throw"]);
  }
  if (budget.maxResultRows !== undefined) {
    if (canChange("max_result_rows")) out.push(["max_result_rows", String(budget.maxResultRows)]);
    if (canChange("result_overflow_mode")) out.push(["result_overflow_mode", "throw"]);
  }
  if (budget.maxResultBytes !== undefined) {
    if (canChange("max_result_bytes")) out.push(["max_result_bytes", String(budget.maxResultBytes)]);
    if (canChange("result_overflow_mode")) out.push(["result_overflow_mode", "throw"]);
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

function enrichBudgetError(err: unknown, frame: Fr, snapshot: CatalogSnapshot): never {
  if (err instanceof ChdfError && err.code === "E-SERVER" && err.server && SERVER_BUDGET_CODES.has(err.server.code)) {
    throw new ChdfError("E-SERVER", err.message, {
      server: err.server,
      suggestion: sortingKeyHint(frame, snapshot),
    });
  }
  throw err;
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
    readonly roles?: readonly RoleOverlay[];
    readonly concurrency?: number;
    readonly databases?: readonly string[];
    readonly now?: () => string;
    readonly budget?: QueryBudget;
    readonly cache?: { readonly memoryBytes?: number; readonly persistent?: boolean };
    readonly endpoint?: string;
    readonly identity?: string;
    readonly auth?: Auth;
  } = {},
): Connection {
  const baseBudget: QueryBudget = options.budget ? validateBudget(options.budget) : Object.freeze({});
  const cacheOpts = options.cache ? validateCacheOptions(options.cache) : validateCacheOptions(undefined);
  const endpoint = options.endpoint ?? "direct";
  const identity = identityOfAuth(options.auth, options.identity);
  const scheduler = new Scheduler(options.concurrency ?? 4);
  const schemaCache = new Map<string, readonly ResultColumn[]>();
  const estimateCache = new Map<string, Estimate>();
  const resultCache = new MemoryCache<ResultTable>(cacheOpts.memoryBytes);
  const valuesCache = new MemoryCache<ValueList>(cacheOpts.memoryBytes);
  const describeCache = new MemoryCache<Profile>(cacheOpts.memoryBytes);
  const nowClock = options.now ?? (() => new Date().toISOString());
  let disconnected = false;
  let inlineSeq = 0;

  const baseCat = buildCatalog(snapshot, options.roles ? { roles: options.roles } : undefined) as Catalog;
  const catalogVersion = baseCat.catalogVersion;

  const checkConnected = (): void => {
    if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
  };

  const truncatingModes = (): readonly OverflowMode[] =>
    capabilities.overflow.filter((o) => o.canTruncate).map((o) => o.mode);

  const activeCodec = (): Codec =>
    getArrowCodec() && capabilities.codec !== "row_binary" ? capabilities.codec : "row_binary";

  const mergeBudget = (execBudget?: QueryBudget): QueryBudget =>
    execBudget === undefined ? baseBudget : Object.freeze({ ...baseBudget, ...validateBudget(execBudget) });

  const makeCacheKey = (compiled: Compiled, settings: readonly (readonly [string, string])[], extra = ""): string => {
    const key: CacheKey = {
      planHash: compiled.planHash,
      params: compiled.params as unknown as CacheKey["params"],
      endpoint,
      identity,
      catalogVersion,
      settings,
      compilerVersion: compiled.compilerVersion,
    };
    return serializeCacheKey(key, extra);
  };

  const canServerReadGuard = (): boolean => {
    const rows = capabilities.settings.find((s) => s.name === "max_rows_to_read");
    const mode = capabilities.settings.find((s) => s.name === "read_overflow_mode");
    return rows?.changeable === true && (mode?.changeable === true || mode?.value === "throw");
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

    const estKey = `${compiled.planHash}:${JSON.stringify(compiled.params)}`;
    let est = estimateCache.get(estKey);
    if (!est) {
      est = await executeEstimateCompiled(frame, compiled, execOptions);
      estimateCache.set(estKey, est);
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
        suggestion: sortingKeyHint(frame, snapshot),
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

  const tableNotDetached = (tbl: ResultTable): boolean =>
    !(IS_DETACHED in (tbl as unknown as Record<symbol, unknown>)) || !(tbl as unknown as TableImpl)[IS_DETACHED]();

  const tableBytes = (tbl: ResultTable): number =>
    BYTE_SIZE in (tbl as unknown as Record<symbol, unknown>) ? (tbl as unknown as TableImpl)[BYTE_SIZE]() : 512;

  async function executeCollect(
    frame: Fr,
    execOptions: (ExecOptions & { readonly maxRows?: number }) | undefined,
    smallHint = false,
  ): Promise<ResultTable> {
    checkConnected();
    const maxRows = execOptions?.maxRows !== undefined ? nonNeg(execOptions.maxRows, "maxRows must be a non-negative integer") : undefined;
    const budget = mergeBudget(execOptions?.budget);

    const codec = activeCodec();
    const nowIso = nowClock();
    const nowMs = Date.parse(nowIso);
    const compiled = compileForExec(frame, codec, nowIso);
    const probeCompiled = maxRows !== undefined ? compileForExec(frame.limit(maxRows + 1), codec, nowIso) : compiled;

    const frameCache = cacheOf(frame);
    const extraSettings: [string, string][] = [
      ...overflowThrowSettings(capabilities, false),
      ...budgetServerSettings(budget, capabilities, false),
    ];
    if (frameCache?.ttl && capabilities.serverQueryCache) {
      extraSettings.push(["use_query_cache", "1"]);
    }
    const useFramed = execOptions?.onProgress !== undefined && capabilities.framedResponses;
    if (useFramed) extraSettings.push(["framing_output_format", "JSONEachPacketBase64"]);

    const effectiveSettings = mergeSettings(probeCompiled.settings, extraSettings);
    const cacheKey = makeCacheKey(compiled, effectiveSettings, `collect:${codec}:${maxRows ?? "all"}`);

    if (frameCache?.ttl && !execOptions?.verify && !execOptions?.onProgress) {
      const hit = resultCache.get(cacheKey, nowMs, tableNotDetached);
      if (hit) {
        return WITH_META in (hit as unknown as Record<symbol, unknown>)
          ? ((hit as unknown as TableImpl)[WITH_META]({ cache: "memory" }) as unknown as ResultTable)
          : hit;
      }
    }

    await runPreflightGuard(frame, compiled, budget, execOptions);

    const queryId = makeQueryId();
    const execQuery: CompiledQuery = { ...probeCompiled, settings: effectiveSettings } as unknown as CompiledQuery;
    const dedupKey = execOptions?.onProgress || execOptions?.verify ? undefined : cacheKey;

    const runOne = async (query: CompiledQuery, signal: AbortSignal, runCompiledChecks: boolean, small: boolean): Promise<ResultTable> => {
      if (runCompiledChecks) await runChecks(transport, compiled.checks, signal);
      const startMs = Date.now();
      let response: Awaited<ReturnType<Transport["execute"]>>;
      try {
        response = await transport.execute({ queryId, query, small, signal });
      } catch (err) {
        enrichBudgetError(err, frame, snapshot);
      }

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

      let bytes: Uint8Array;
      try {
        bytes = await readAllBatches(response.batches);
        if (progressTask) await progressTask;
      } catch (err) {
        enrichBudgetError(err, frame, snapshot);
      }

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
          const unrewrittenQuery: CompiledQuery = { ...unrewritten, settings: mergeSettings(unrewritten.settings, extraSettings) } as unknown as CompiledQuery;
          const baseline = await runOne(unrewrittenQuery, signal, false, smallHint || codec === "row_binary");
          if (!tablesEqual(primary, baseline, primary.meta.order === "total")) {
            fail("E-INTERNAL", "Differential verification failed: rewritten and unrewritten queries returned different results (L3).");
          }
        }
        return primary;
      },
      { key: dedupKey, slot: execOptions?.slot, signal: execOptions?.signal },
    );

    if (frameCache?.ttl && !deduped && !execOptions?.verify) {
      const ttlMs = Number(BigInt(frameCache.ttl.ns) / 1_000_000n);
      if (ttlMs > 0) resultCache.set(cacheKey, decoded, tableBytes(decoded), nowMs + ttlMs);
    }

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
    const budget = mergeBudget(execOptions?.budget);
    const compiled = compileForExec(frame.limit(1), "row_binary", nowClock());
    await runPreflightGuard(frame, compiled, budget, execOptions);
    const settings = mergeSettings(compiled.settings, [
      ...overflowThrowSettings(capabilities, false),
      ...budgetServerSettings(budget, capabilities, false),
    ]);
    const execQuery: CompiledQuery = { ...compiled, settings } as unknown as CompiledQuery;
    const { value } = await scheduler.run(
      async (signal) => {
        await runChecks(transport, compiled.checks, signal);
        const queryId = makeQueryId();
        let response: Awaited<ReturnType<Transport["execute"]>>;
        let bytes: Uint8Array;
        try {
          response = await transport.execute({ queryId, query: execQuery, small: true, signal });
          bytes = await readAllBatches(response.batches);
        } catch (err) {
          enrichBudgetError(err, frame, snapshot);
        }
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
    const budget = mergeBudget(execOptions?.budget);
    const arrow = getArrowCodec();
    const codec = activeCodec();
    const expectedCols = expectedColumnsOf(frame);

    return (async function* (): AsyncIterableIterator<ResultTable> {
      checkConnected();
      const compiled = compileForExec(frame, codec, nowClock());
      await runPreflightGuard(frame, compiled, budget, execOptions);
      const settings = mergeSettings(compiled.settings, [
        ...overflowThrowSettings(capabilities, false),
        ...budgetServerSettings(budget, capabilities, false),
      ]);
      const execQuery: CompiledQuery = { ...compiled, settings } as unknown as CompiledQuery;
      const lease = await scheduler.acquire({ slot: execOptions?.slot, signal: execOptions?.signal });
      try {
        await runChecks(transport, compiled.checks, lease.signal);
        const queryId = makeQueryId();
        const startMs = Date.now();
        let response: Awaited<ReturnType<Transport["execute"]>>;
        try {
          response = await transport.execute({ queryId, query: execQuery, small: codec === "row_binary", signal: lease.signal });
        } catch (err) {
          enrichBudgetError(err, frame, snapshot);
        }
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

  async function executeEstimateCompiled(frame: Fr, compiled: Compiled, execOptions?: ExecOptions): Promise<Estimate> {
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

  async function executeEstimate(frame: Fr, execOptions?: ExecOptions): Promise<Estimate> {
    checkConnected();
    const compiled = compileForExec(frame, "row_binary", nowClock());
    return executeEstimateCompiled(frame, compiled, execOptions);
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

  async function executeValues(
    frame: Fr,
    column: unknown,
    rawOptions?: ValuesOptions & ExecOptions,
  ): Promise<ValueList> {
    checkConnected();
    if (typeof column !== "string" || !column) fail("E-TYPE", `values() takes a column name string, not ${typeof column}.`);
    const opts = rawOptions ?? {};
    const counts = opts.counts === undefined ? true : typeof opts.counts === "boolean" ? opts.counts : fail("E-TYPE", "values({ counts }) must be true or false.");
    const order = opts.order === undefined ? (counts ? "count" : "value") : opts.order === "count" || opts.order === "value" ? opts.order : fail("E-TYPE", `values({ order }) must be "count" or "value", not ${String(opts.order)}.`);
    if (!counts && order === "count") fail("E-TYPE", 'values({ counts: false, order: "count" }) cannot order by count without counts.');
    const limit = opts.limit === undefined ? 100 : nonNeg(opts.limit, "values({ limit }) must be a non-negative integer");
    const scan = opts.scan === undefined ? "bounded" : opts.scan === "bounded" || opts.scan === "full" ? opts.scan : fail("E-TYPE", `values({ scan }) must be "bounded" or "full", not ${String(opts.scan)}.`);

    const budget = mergeBudget(opts.budget);
    const discoveryRows = budget.discoveryRows ?? DEFAULT_DISCOVERY_ROWS;
    const base = scan === "bounded" ? boundFrame(frame, discoveryRows) : frame;

    const searchOpts = {
      ...(opts.search !== undefined ? { search: opts.search } : {}),
      ...(opts.match !== undefined ? { match: opts.match } : {}),
      ...(opts.ignoreCase !== undefined ? { ignoreCase: opts.ignoreCase } : {}),
      ...(opts.dropNull !== undefined ? { dropNull: opts.dropNull } : {}),
    };
    const queryFrame = (
      counts
        ? base.valueCounts(column, { ...searchOpts, order })
        : base.distinctValues(column, searchOpts)
    ).limit(limit + 1);

    const codec = activeCodec();
    const nowIso = nowClock();
    const nowMs = Date.parse(nowIso);
    const compiled = compileForExec(queryFrame, codec, nowIso);
    const frameCache = cacheOf(frame);
    const isBounded = scan === "bounded";
    const extraSettings: [string, string][] = [
      ...overflowThrowSettings(capabilities, isBounded),
      ...budgetServerSettings(budget, capabilities, isBounded),
    ];
    if (frameCache?.ttl && capabilities.serverQueryCache) extraSettings.push(["use_query_cache", "1"]);
    const settings = mergeSettings(compiled.settings, extraSettings);
    const cacheKey = makeCacheKey(compiled, settings, `values:${column}:${limit}:${counts}:${scan}`);

    if (frameCache?.ttl && !opts.verify) {
      const hit = valuesCache.get(cacheKey, nowMs);
      if (hit) {
        return Object.freeze({ ...hit, meta: Object.freeze({ ...hit.meta, cache: "memory" as const }) });
      }
    }

    if (!isBounded) await runPreflightGuard(queryFrame, compiled, budget, opts);

    const queryId = makeQueryId();
    const execQuery: CompiledQuery = { ...compiled, settings } as unknown as CompiledQuery;
    const { value: list, deduped } = await scheduler.run(
      async (signal) => {
        await runChecks(transport, compiled.checks, signal);
        let response: Awaited<ReturnType<Transport["execute"]>>;
        let bytes: Uint8Array;
        try {
          response = await transport.execute({ queryId, query: execQuery, small: true, signal });
          bytes = await readAllBatches(response.batches);
        } catch (err) {
          enrichBudgetError(err, frame, snapshot);
        }
        const wireInfo = responseMeta.get(response);
        const baseMeta = makeMetaShared(queryId, queryFrame, compiled, wireInfo);
        const table = decodeVerified(response, bytes, baseMeta, expectedColumnsOf(queryFrame));
        const limitHit = table.numRows > limit;
        const takeRows = Math.min(table.numRows, limit);
        const valCol = table.col("value" as never);
        const cntCol = counts ? table.col("count" as never) : undefined;

        let totalSeen = 0n;
        if (cntCol) {
          for (let r = 0; r < table.numRows; r++) totalSeen += BigInt(cntCol.get(r) as bigint | number);
        }
        const items: ValueItem<unknown>[] = [];
        for (let r = 0; r < takeRows; r++) {
          const val = valCol.get(r);
          if (cntCol) {
            items.push(Object.freeze({ value: val, count: BigInt(cntCol.get(r) as bigint | number) }));
          } else {
            items.push(Object.freeze({ value: val }));
          }
        }

        const searchParam = opts.search instanceof Placeholder ? opts.search : undefined;
        const hasActiveSearch =
          opts.search !== undefined &&
          !(searchParam !== undefined && !searchParam.required && !compiled.params.some((p) => p.name === searchParam.name));
        const boundHit =
          isBounded &&
          ((wireInfo?.summary?.rowsRead !== undefined && wireInfo.summary.rowsRead >= BigInt(discoveryRows)) ||
            (counts && totalSeen >= BigInt(discoveryRows)));

        let complete: Completeness;
        if (limitHit || boundHit || hasActiveSearch) {
          complete = false;
        } else if (
          baseMeta.complete === "unknown" ||
          (isBounded && wireInfo?.summary?.rowsRead === undefined && !allLeafTablesKnownUnder(frame.node, snapshot, discoveryRows))
        ) {
          complete = "unknown";
        } else {
          complete = true;
        }

        const meta: ResultMeta = Object.freeze({
          ...baseMeta,
          complete,
          ...(limitHit && !baseMeta.incomplete ? { incomplete: Object.freeze({ reason: "limit" as const }) } : {}),
        });
        const field = frame.info().fields.find((f) => f.name === column);
        return Object.freeze({
          column,
          domain: field?.domain ?? Object.freeze({}),
          values: Object.freeze(items),
          complete,
          readAt: nowIso,
          meta,
        });
      },
      { key: opts.verify ? undefined : cacheKey, slot: opts.slot, signal: opts.signal },
    );

    if (frameCache?.ttl && !deduped && !opts.verify) {
      const ttlMs = Number(BigInt(frameCache.ttl.ns) / 1_000_000n);
      if (ttlMs > 0) valuesCache.set(cacheKey, list, 256 + list.values.length * 64, nowMs + ttlMs);
    }

    if (deduped) {
      return Object.freeze({ ...list, meta: Object.freeze({ ...list.meta, cache: "inflight" as const }) });
    }
    return list;
  }

  async function executeDescribe(
    frame: Fr,
    rawOptions?: DescribeOptions<Record<string, never>> & ExecOptions,
  ): Promise<Profile> {
    checkConnected();
    const opts = rawOptions ?? {};
    const top = opts.top === undefined ? 5 : nonNeg(opts.top, "describe({ top }) must be a non-negative integer");
    const exact = opts.exact === undefined ? false : typeof opts.exact === "boolean" ? opts.exact : fail("E-TYPE", "describe({ exact }) must be true or false.");
    const scan = opts.scan === undefined ? "bounded" : opts.scan === "bounded" || opts.scan === "full" ? opts.scan : fail("E-TYPE", `describe({ scan }) must be "bounded" or "full", not ${String(opts.scan)}.`);

    // Resolve schema columns (typed frame offline, or dynamic frame via DESCRIBE).
    const allCols: readonly { readonly name: string; readonly typeText: string; readonly dtype: ChDtype }[] =
      frame.cols.length > 0
        ? frame.cols.map((c) => {
            const typeText = c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text;
            return { name: c.name, typeText, dtype: parseDtype(typeText) };
          })
        : await executeSchema(frame, opts);

    let targetCols = allCols;
    if (opts.columns !== undefined) {
      if (!Array.isArray(opts.columns) || !opts.columns.length) fail("E-TYPE", "describe({ columns }) must be a non-empty array of column names.");
      const byName = new Map(allCols.map((c) => [c.name, c]));
      targetCols = opts.columns.map((name) => {
        if (typeof name !== "string") fail("E-TYPE", "describe({ columns }) entries must be strings.");
        const found = byName.get(name);
        if (!found) fail("E-NAME", `Frame has no column ${JSON.stringify(name)}.`, { suggestion: `Available columns: ${allCols.map((c) => c.name).join(", ")}.` });
        return found;
      });
    }

    const budget = mergeBudget(opts.budget);
    const discoveryRows = budget.discoveryRows ?? DEFAULT_DISCOVERY_ROWS;
    const isBounded = scan === "bounded";
    const base = isBounded ? boundFrame(frame, discoveryRows) : frame;

    const nowIso = nowClock();
    const nowMs = Date.parse(nowIso);
    const compiled = compileForExec(base, "row_binary", nowIso);
    const frameCache = cacheOf(frame);
    const extraSettings: [string, string][] = [
      ...overflowThrowSettings(capabilities, isBounded),
      ...budgetServerSettings(budget, capabilities, isBounded),
    ];
    if (frameCache?.ttl && capabilities.serverQueryCache) extraSettings.push(["use_query_cache", "1"]);
    const settings = mergeSettings(compiled.settings, extraSettings);
    const colKey = targetCols.map((c) => c.name).join(",");
    const cacheKey = makeCacheKey(compiled, settings, `describe:${colKey}:${top}:${exact}:${scan}`);

    if (frameCache?.ttl && !opts.verify) {
      const hit = describeCache.get(cacheKey, nowMs);
      if (hit) {
        return Object.freeze({ ...hit, meta: Object.freeze({ ...hit.meta, cache: "memory" as const }) });
      }
    }

    if (!isBounded) await runPreflightGuard(base, compiled, budget, opts);

    const loadFactor = Math.max(100, Math.min(top * 10, 10_000));
    const exprs: string[] = ["count() AS `_chdf_rows`"];
    for (let i = 0; i < targetCols.length; i++) {
      const col = targetCols[i]!;
      const ref = `_chdf_d.${quoteIdent(col.name)}`;
      const core = unwrapDtype(col.dtype);
      exprs.push(`countIf(isNull(${ref})) AS \`_chdf_null_${i}\``);
      if (core.kind === "float") exprs.push(`countIf(isNaN(${ref})) AS \`_chdf_nan_${i}\``);
      exprs.push(`${exact ? "uniqExact" : "uniq"}(${ref}) AS \`_chdf_dist_${i}\``);
      if (isOrderable(core)) {
        if (core.kind === "float") {
          exprs.push(`minOrNull(if(isNaN(${ref}), NULL, ${ref})) AS \`_chdf_min_${i}\``);
          exprs.push(`maxOrNull(if(isNaN(${ref}), NULL, ${ref})) AS \`_chdf_max_${i}\``);
        } else {
          exprs.push(`minOrNull(${ref}) AS \`_chdf_min_${i}\``);
          exprs.push(`maxOrNull(${ref}) AS \`_chdf_max_${i}\``);
        }
      }
      if (isNumeric(core)) exprs.push(`avgOrNull(toFloat64(${ref})) AS \`_chdf_mean_${i}\``);
      if (top > 0 && core.kind !== "opaque") exprs.push(`topK(${top}, ${loadFactor}, 'counts')(${ref}) AS \`_chdf_top_${i}\``);
    }

    const sqlText = `SELECT ${exprs.join(", ")} FROM (${compiled.sql}) AS _chdf_d`;
    const queryId = makeQueryId();
    const execQuery: CompiledQuery = {
      ...compiled,
      sql: sqlText,
      wireSql: `${sqlText} FORMAT RowBinaryWithNamesAndTypes`,
      codec: "row_binary",
      settings,
    } as unknown as CompiledQuery;

    const { value: profile, deduped } = await scheduler.run(
      async (signal) => {
        await runChecks(transport, compiled.checks, signal);
        let response: Awaited<ReturnType<Transport["execute"]>>;
        let bytes: Uint8Array;
        try {
          response = await transport.execute({ queryId, query: execQuery, small: true, signal });
          bytes = await readAllBatches(response.batches);
        } catch (err) {
          enrichBudgetError(err, frame, snapshot);
        }
        const wireInfo = responseMeta.get(response);
        const raw = decodeRowBinaryRaw(bytes);
        verifyRowCount(response, raw.rows);
        const byCol = new Map(raw.columns.map((c) => [c.info.name, c]));
        const readCell = (name: string): unknown => {
          const c = byCol.get(name);
          if (!c || raw.rows === 0) return null;
          if (c.validity && (c.validity[0]! & 1) === 0) return null;
          return c.readValue(0);
        };

        const rows = BigInt((readCell("_chdf_rows") as bigint | number | null) ?? 0);
        const summaries: ColumnSummary[] = targetCols.map((col, i) => {
          const core = unwrapDtype(col.dtype);
          const nulls = BigInt((readCell(`_chdf_null_${i}`) as bigint | number | null) ?? 0);
          const nans = core.kind === "float" ? BigInt((readCell(`_chdf_nan_${i}`) as bigint | number | null) ?? 0) : undefined;
          const distCount = BigInt((readCell(`_chdf_dist_${i}`) as bigint | number | null) ?? 0);
          const minRaw = isOrderable(core) ? readCell(`_chdf_min_${i}`) : null;
          const maxRaw = isOrderable(core) ? readCell(`_chdf_max_${i}`) : null;
          const minVal = minRaw !== null ? canonicalTextValue(minRaw) : null;
          const maxVal = maxRaw !== null ? canonicalTextValue(maxRaw) : null;
          const meanRaw = isNumeric(core) ? readCell(`_chdf_mean_${i}`) : null;
          const meanVal = meanRaw !== null ? Number(meanRaw) : undefined;

          const topItems: { readonly value: CanonicalText | null; readonly count: CanonicalText; readonly _n: bigint }[] = [];
          if (top > 0 && core.kind !== "opaque") {
            const rawTop = readCell(`_chdf_top_${i}`) as readonly (readonly [unknown, bigint | number, bigint | number])[] | null;
            if (Array.isArray(rawTop)) {
              for (const tup of rawTop) {
                const cnt = BigInt(tup[1]);
                topItems.push({ value: canonicalTextValue(tup[0]), count: String(cnt) as CanonicalText, _n: cnt });
              }
            }
            if (nulls > 0n) {
              topItems.push({ value: null, count: String(nulls) as CanonicalText, _n: nulls });
            }
            topItems.sort((a, b) => {
              if (b._n !== a._n) return b._n > a._n ? 1 : -1;
              if (a.value === b.value) return 0;
              if (a.value === null) return 1;
              if (b.value === null) return -1;
              return a.value < b.value ? -1 : 1;
            });
          }
          const topFinal: readonly DomainValue[] = Object.freeze(
            topItems.slice(0, top).map(({ value, count }) => Object.freeze({ value, count })),
          );

          return Object.freeze({
            column: col.name,
            typeText: col.typeText,
            nulls,
            ...(nans !== undefined ? { nans } : {}),
            distinct: Object.freeze({ count: distCount, exact }),
            ...(minVal !== null ? { min: minVal } : {}),
            ...(maxVal !== null ? { max: maxVal } : {}),
            ...(meanVal !== undefined ? { mean: meanVal } : {}),
            top: topFinal,
          });
        });

        const baseMeta = makeMetaShared(queryId, base, compiled, wireInfo);
        const boundHit =
          isBounded &&
          (rows >= BigInt(discoveryRows) ||
            (wireInfo?.summary?.rowsRead !== undefined && wireInfo.summary.rowsRead >= BigInt(discoveryRows)));
        let complete: Completeness;
        if (boundHit) {
          complete = false;
        } else if (
          baseMeta.complete === "unknown" ||
          (isBounded && wireInfo?.summary?.rowsRead === undefined && !allLeafTablesKnownUnder(frame.node, snapshot, discoveryRows))
        ) {
          complete = "unknown";
        } else {
          complete = true;
        }
        const approx: readonly ("distinct" | "top")[] = Object.freeze([
          ...(exact ? ([] as const) : (["distinct"] as const)),
          ...(top > 0 ? (["top"] as const) : ([] as const)),
        ]);
        const meta: ResultMeta = Object.freeze({ ...baseMeta, complete });
        return Object.freeze({
          rows,
          columns: Object.freeze(summaries),
          complete,
          approximate: approx,
          readAt: nowIso,
          meta,
        });
      },
      { key: opts.verify ? undefined : cacheKey, slot: opts.slot, signal: opts.signal },
    );

    if (frameCache?.ttl && !deduped && !opts.verify) {
      const ttlMs = Number(BigInt(frameCache.ttl.ns) / 1_000_000n);
      if (ttlMs > 0) describeCache.set(cacheKey, profile, 512 + profile.columns.length * 256, nowMs + ttlMs);
    }

    if (deduped) {
      return Object.freeze({ ...profile, meta: Object.freeze({ ...profile.meta, cache: "inflight" as const }) });
    }
    return profile;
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
        case "values":
          return executeValues(frame, args[0], args[1] as (ValuesOptions & ExecOptions) | undefined);
        case "describe":
          return executeDescribe(frame, args[0] as (DescribeOptions<Record<string, never>> & ExecOptions) | undefined);
        case "toArrow": {
          checkConnected();
          const arrow = getArrowCodec();
          if (!arrow) notYet("Frame.toArrow()", 'Import "chdf/arrow" to enable ArrowStream encoding and decoding.');
          const execOptions = args[0] as ExecOptions | undefined;
          const budget = mergeBudget(execOptions?.budget);
          const codec = activeCodec();
          const compiled = compileForExec(frame, codec, nowClock());
          const queryId = makeQueryId();
          const settings = mergeSettings(compiled.settings, [
            ...overflowThrowSettings(capabilities, false),
            ...budgetServerSettings(budget, capabilities, false),
          ]);
          const execQuery: CompiledQuery = { ...compiled, settings } as unknown as CompiledQuery;
          return runPreflightGuard(frame, compiled, budget, execOptions).then(() =>
            scheduler
              .run(
                async (signal) => {
                  await runChecks(transport, compiled.checks, signal);
                  let response: Awaited<ReturnType<Transport["execute"]>>;
                  let bytes: Uint8Array;
                  try {
                    response = await transport.execute({ queryId, query: execQuery, small: codec === "row_binary", signal });
                    bytes = await readAllBatches(response.batches);
                  } catch (err) {
                    enrichBudgetError(err, frame, snapshot);
                  }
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
              .then((r) => r.value),
          );
        }
        default:
          return notYet(`Frame.${name}()`);
      }
    },
  };

  // Build underlying offline Catalog and attach our executor to every table and derived frame.
  const wrapCatalog = (cat: Catalog, roles?: readonly RoleOverlay[]): Connection => {
    const db = Object.create(null) as Record<string, Record<string, Table | UnopenedTable>>;
    const baseDb = cat.db as unknown as Record<string, Record<string, Table>>;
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
      catalogVersion: cat.catalogVersion,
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

      frame: takes("frame", 1, (plan: unknown) => attachFrame((cat.frame as unknown as (p: unknown) => Fr)(plan), exec)),

      annotate: takes("annotate", 1, (overlays: unknown) => {
        const nextCat = (cat.annotate as (o: unknown) => Catalog)(overlays);
        return wrapCatalog(nextCat, [...(roles ?? []), ...((overlays as readonly RoleOverlay[]) ?? [])]);
      }),

      info: takes("info", 0, () => cat.info()),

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
        resultCache.clear();
        valuesCache.clear();
        describeCache.clear();
        estimateCache.clear();
        schemaCache.clear();
        scheduler.abortAll();
      }),
    };

    return Object.freeze(conn) as unknown as Connection;
  };

  return wrapCatalog(baseCat, options.roles);
}

/** Connect to a ClickHouse server, probe its capabilities, and return a `Connection` (§4.1, §9.1). */
export function connectImpl(options: unknown): Promise<Connection> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail("E-TYPE", "connect() takes an options record with { url }.");
  }
  const opts = options as ConnectOptions;
  const validatedBudget = opts.budget !== undefined ? validateBudget(opts.budget) : undefined;
  const validatedCache = opts.cache !== undefined ? validateCacheOptions(opts.cache) : undefined;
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
      ...(validatedBudget ? { budget: validatedBudget } : {}),
      ...(validatedCache ? { cache: validatedCache } : {}),
      ...(opts.url ? { endpoint: opts.url } : {}),
      ...(opts.auth ? { auth: opts.auth } : {}),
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
