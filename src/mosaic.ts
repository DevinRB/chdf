// Zero-dependency Mosaic connector, hybrid pre-agg cube (uwdata/mosaic#1452),
// pure URL state serialization (L8, L10, L11), and zero-CDN Tufte-slate Explore UI handler (ADR 0249).
//
// Imports zero `@uwdata/mosaic-core`, zero `node:*` built-ins, and zero static Arrow/Flechette modules.
// `getArrowCodec()` is queried lazily when `type: "arrow"` is requested.

import type {
  AnalyticalRequest,
  BindValue,
  CatalogSnapshot,
  Connection,
  Frame,
  LocalFrame,
  Measure,
  RequestPolicy,
  ResultMeta,
  SealedClient,
  SemanticModel,
  Table,
  TimeRange,
  ValidatedAnalyticalRequest,
  WhereClause,
  WhereExpr,
  WhereOp,
} from "../spec/contracts.ts";
import { getArrowCodec } from "./codec.ts";
import { connectionTransport } from "./connect.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl } from "./cursor.ts";
import { isDateValue, isDecimalValue, isInstantValue } from "./dtype.ts";
import { fail } from "./errors.ts";
import { isFrame } from "./frame.ts";
import { concatBytes, randomQueryId } from "./http-wire.ts";
import { toLocal } from "./local.ts";
import { validateRequest } from "./model.ts";
import { IR_VERSION } from "./plan.ts";
import { decodeRowBinary } from "./rowbinary.ts";
import { sha256Bytes } from "./sha256.ts";
import { COMPILER_VERSION, quote } from "./sql.ts";
import { takes } from "./takes.ts";
import { fixedDuration } from "./value.ts";
import { wireParams } from "./wire.ts";

const FORBIDDEN_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$.]*$/;
const MAX_URL_LENGTH = 16_384;
const MAX_URL_LIST_ITEMS = 64;
const MAX_WHERE_DEPTH = 12;

const ALLOWED_WHERE_OPS = /* @__PURE__ */ new Set<WhereOp>([
  "eq", "ne", "gt", "gte", "lt", "lte", "in", "notIn", "isNull", "notNull",
  "contains", "icontains", "startsWith", "endsWith", "matches", "like", "ilike", "between",
]);

const MUTATING_SQL_RE = /^\s*(?:INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|RENAME|ATTACH|DETACH|GRANT|REVOKE|OPTIMIZE|SYSTEM|KILL|SET|USE|EXCHANGE)\b/i;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function assertSafeIdent(name: unknown, what: string): string {
  if (typeof name !== "string" || !name || FORBIDDEN_KEYS.has(name) || !SAFE_IDENT_RE.test(name)) {
    fail("E-TYPE", `${what} must be a safe identifier, got ${JSON.stringify(name)}.`);
  }
  return name;
}

function assertSafeTableName(name: string): string {
  const parts = name.split(".");
  if (parts.length < 1 || parts.length > 2) {
    fail("E-TYPE", `Table name ${JSON.stringify(name)} must be <table> or <db.table>.`);
  }
  return parts.map((p) => quote(assertSafeIdent(p, "Table identifier"))).join(".");
}

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof val === "object" && "toNumber" in val && typeof (val as { toNumber: unknown }).toNumber === "function") {
    const n = (val as { toNumber(): number }).toNumber();
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toJsonScalar(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val === "bigint") {
    return val >= -9_007_199_254_740_991n && val <= 9_007_199_254_740_991n ? Number(val) : val.toString();
  }
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  if (typeof val === "object" && "toJSON" in val && typeof (val as { toJSON: unknown }).toJSON === "function") {
    return (val as { toJSON(): unknown }).toJSON();
  }
  return val;
}

function normalizeRow(row: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(row)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = toJsonScalar(row[k]);
  }
  return out;
}

function rowsFromTable(table: Table): Record<string, unknown>[] {
  if (typeof table.toSerializableRows === "function") {
    return table.toSerializableRows({ bigintAsString: "unsafe" }) as Record<string, unknown>[];
  }
  if (typeof table.toObjects === "function") {
    return table.toObjects().map((r) => normalizeRow(r as Readonly<Record<string, unknown>>));
  }
  return [...table.rows()].map((r) => normalizeRow(r as Readonly<Record<string, unknown>>));
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += alpha[b0 >>> 2]!;
    out += alpha[((b0 & 3) << 4) | (b1 >>> 4)]!;
    out += i + 1 < bytes.length ? alpha[((b1 & 15) << 2) | (b2 >>> 6)]! : "=";
    out += i + 2 < bytes.length ? alpha[b2 & 63]! : "=";
  }
  return out;
}

// ---- Structural @uwdata/mosaic-core Connector interfaces (zero external deps) ----

/** Structural Arrow-like table compatible with `@uwdata/mosaic-core` consumers. */
export interface MosaicArrowTableLike {
  readonly numRows: number;
  readonly numCols: number;
  readonly columns: readonly { readonly name: string; readonly typeText: string }[];
  getChild?(name: string): unknown;
  toArray(): readonly Readonly<Record<string, unknown>>[];
  toIPC?(): Uint8Array;
}

/** Structural Mosaic query descriptor accepted by `MosaicConnector.query()`. */
export interface MosaicQuery {
  readonly type?: "arrow" | "json" | "exec";
  readonly sql?: string;
  readonly filter?: readonly WhereExpr[] | Readonly<Record<string, unknown>>;
  readonly groupBy?: readonly string[];
  readonly measures?: readonly (string | { readonly name: string; readonly agg?: MosaicAggOp; readonly column?: string })[];
  readonly orderBy?: readonly (string | { readonly by: string; readonly dir?: "asc" | "desc" })[];
  readonly limit?: number;
  readonly offset?: number;
  readonly arrowFormat?: "ipc" | "table";
  readonly [extra: string]: unknown;
}

export type MosaicAggOp = "sum" | "mean" | "avg" | "min" | "max" | "count" | "first" | "last" | "ratio";

/** Structural `@uwdata/mosaic-core` Connector interface. */
export interface MosaicConnector {
  query(query: MosaicQuery): Promise<unknown>;
}

// ---- Hybrid Pre-Aggregated Cube Connector (uwdata/mosaic#1452) ----

export type HybridMeasureKind = "additive" | "ratio" | "snapshot" | "nonAdditive";

export interface HybridPreaggMeasureSpec {
  readonly name: string;
  readonly column?: string;
  readonly kind: HybridMeasureKind;
  readonly numerator?: string;
  readonly denominator?: string;
  readonly scale?: number;
  readonly entityKey?: readonly string[];
  readonly unit?: string;
  readonly reason?: string;
}

export interface HybridPreaggBinSpec {
  readonly column: string;
  readonly alias?: string;
  readonly interval?: string;
  readonly step?: number;
}

export type HybridPreaggSource =
  | Connection<any>
  | SealedClient<any>
  | LocalFrame<any>
  | Table<any>
  | readonly Readonly<Record<string, unknown>>[]
  | { readonly frame: Frame<any> };

export interface HybridPreaggOptions {
  /** Target table name (`"table"` or `"db.table"`) when sourcing from a `Connection`. */
  readonly table?: string;
  /** Sealed query alias or hash when sourcing from a `SealedClient`. */
  readonly queryId?: string;
  /** Optional bound parameters passed to a `SealedClient`. */
  readonly params?: Readonly<Record<string, BindValue>>;
  /** Dimension or bin columns forming the pre-aggregated cube axes. */
  readonly dimensions?: readonly (string | HybridPreaggBinSpec)[];
  /** Explicit measure definitions honoring `Measure.kind` re-aggregation safety. */
  readonly measures?: readonly HybridPreaggMeasureSpec[] | Readonly<Record<string, HybridMeasureKind | Omit<HybridPreaggMeasureSpec, "name"> | Measure>>;
  /** Optional time column used for snapshot ordering and sparklines. */
  readonly timeColumn?: string;
  /** Optional initial read-only filter predicates applied when building the cube. */
  readonly where?: readonly WhereExpr[];
  /** Optional maximum number of rows hydrated into the local cube (default `100_000`). */
  readonly maxCubeRows?: number;
  /** Default return shape for `type: "arrow"` (`"ipc"` returns `Uint8Array`, `"table"` returns Arrow-like table). */
  readonly arrowFormat?: "ipc" | "table";
}

export interface HybridPreaggStats {
  readonly remoteQueries: number;
  readonly localQueries: number;
  readonly lastLocalMs: number;
  readonly cubeRows: number;
  readonly hydrated: boolean;
}

export interface HybridPreaggCubeMeta {
  readonly numRows: number;
  readonly dimensions: readonly string[];
  readonly measures: Readonly<Record<string, HybridPreaggMeasureSpec>>;
  readonly timeColumn?: string;
  readonly hydratedAt: string;
  readonly sourceSql?: string;
  readonly queryCount: number;
}

export interface HybridPreaggConnector extends MosaicConnector {
  readonly measureMeta: Readonly<Record<string, HybridPreaggMeasureSpec>>;
  readonly localFrame: () => LocalFrame<any> | undefined;
  hydrate(): Promise<HybridPreaggCubeMeta>;
  refresh(): Promise<HybridPreaggCubeMeta>;
  cube(): HybridPreaggCubeMeta | undefined;
  stats(): HybridPreaggStats;
  reset(): void;
}

function normalizeMeasureMap(
  raw: HybridPreaggOptions["measures"],
  roleMeasures?: Readonly<Record<string, Measure>>,
): Readonly<Record<string, HybridPreaggMeasureSpec>> {
  const out: Record<string, HybridPreaggMeasureSpec> = {};
  const addSpec = (spec: HybridPreaggMeasureSpec): void => {
    if (FORBIDDEN_KEYS.has(spec.name)) fail("E-TYPE", `Forbidden measure name ${JSON.stringify(spec.name)}.`);
    out[spec.name] = Object.freeze({
      name: spec.name,
      ...(spec.column ? { column: spec.column } : {}),
      kind: spec.kind,
      ...(spec.numerator ? { numerator: spec.numerator } : {}),
      ...(spec.denominator ? { denominator: spec.denominator } : {}),
      ...(spec.scale !== undefined ? { scale: spec.scale } : {}),
      ...(spec.entityKey ? { entityKey: Object.freeze([...spec.entityKey]) } : {}),
      ...(spec.unit ? { unit: spec.unit } : {}),
      ...(spec.reason ? { reason: spec.reason } : {}),
    });
  };
  if (roleMeasures) {
    for (const [col, role] of Object.entries(roleMeasures)) {
      if (role.kind === "none") continue;
      addSpec({
        name: col,
        column: col,
        kind: role.kind,
        ...(role.kind === "ratio" ? { numerator: role.numerator, denominator: role.denominator, ...(role.scale !== undefined ? { scale: role.scale } : {}) } : {}),
        ...(role.kind === "snapshot" ? { entityKey: role.entityKey } : {}),
        ...("unit" in role && role.unit ? { unit: role.unit } : {}),
        ...(role.kind === "nonAdditive" && role.reason ? { reason: role.reason } : {}),
      });
    }
  }
  if (Array.isArray(raw)) {
    for (const item of raw) addSpec(item);
  } else if (isPlainRecord(raw)) {
    for (const [name, entry] of Object.entries(raw)) {
      if (typeof entry === "string") {
        addSpec({ name, column: name, kind: entry as HybridMeasureKind });
      } else if (isPlainRecord(entry)) {
        const rec = entry as Record<string, unknown>;
        const kind = rec["kind"];
        if (kind === "none") {
          delete out[name];
          continue;
        }
        if (kind !== "additive" && kind !== "ratio" && kind !== "snapshot" && kind !== "nonAdditive") {
          fail("E-TYPE", `Measure ${JSON.stringify(name)} has invalid kind ${JSON.stringify(kind)}.`);
        }
        addSpec({
          name,
          column: typeof rec["column"] === "string" ? rec["column"] : name,
          kind,
          ...(typeof rec["numerator"] === "string" ? { numerator: rec["numerator"] } : {}),
          ...(typeof rec["denominator"] === "string" ? { denominator: rec["denominator"] } : {}),
          ...(typeof rec["scale"] === "number" ? { scale: rec["scale"] } : {}),
          ...(Array.isArray(rec["entityKey"]) ? { entityKey: rec["entityKey"] as readonly string[] } : {}),
          ...(typeof rec["unit"] === "string" ? { unit: rec["unit"] } : {}),
          ...(typeof rec["reason"] === "string" ? { reason: rec["reason"] } : {}),
        });
      }
    }
  }
  return Object.freeze(out);
}

function isSealedClientLike(src: unknown): src is SealedClient<any> {
  return (
    src !== null &&
    typeof src === "object" &&
    typeof (src as SealedClient).run === "function" &&
    typeof (src as SealedClient).call === "function" &&
    isPlainRecord((src as SealedClient).manifest)
  );
}

function isLocalFrameLike(src: unknown): src is LocalFrame<any> {
  return (
    src !== null &&
    typeof src === "object" &&
    !isFrame(src) &&
    typeof (src as LocalFrame).collect === "function" &&
    typeof (src as LocalFrame).groupBy === "function" &&
    typeof (src as LocalFrame).filter === "function"
  );
}

function isTableLike(src: unknown): src is Table<any> {
  return (
    src !== null &&
    typeof src === "object" &&
    Array.isArray((src as Table).columns) &&
    typeof (src as Table).numRows === "number" &&
    typeof (src as Table).col === "function"
  );
}

function isConnectionLike(src: unknown): src is Connection<any> {
  return (
    src !== null &&
    typeof src === "object" &&
    (typeof (src as Connection).table === "function" ||
      typeof (src as { queryAsync?: unknown }).queryAsync === "function" ||
      typeof (src as { query?: unknown }).query === "function" ||
      typeof (src as { raw?: unknown }).raw === "function")
  );
}

function buildPreaggSql(
  tableName: string,
  dims: readonly (string | HybridPreaggBinSpec)[],
  measures: Readonly<Record<string, HybridPreaggMeasureSpec>>,
  maxRows: number,
  where?: readonly WhereExpr[],
): { readonly sql: string; readonly params: readonly { readonly name: string; readonly type: string; readonly value: string }[] } {
  const fqTable = assertSafeTableName(tableName);
  const selectParts: string[] = [];
  const groupParts: string[] = [];
  const seenCols = new Set<string>();
  const addSel = (expr: string, alias?: string): void => {
    const key = alias ?? expr;
    if (seenCols.has(key)) return;
    seenCols.add(key);
    selectParts.push(alias ? `${expr} AS ${quote(alias)}` : expr);
  };

  const srcCol = (col: string): string => `_chdf_s.${quote(col)}`;

  for (const d of dims) {
    if (typeof d === "string") {
      const col = assertSafeIdent(d, "Dimension");
      addSel(srcCol(col), col);
      groupParts.push(quote(col));
    } else {
      const col = assertSafeIdent(d.column, "Bin column");
      const alias = assertSafeIdent(d.alias ?? col, "Bin alias");
      if (d.interval) {
        if (!/^[1-9]\d*\s+(?:SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|QUARTER|YEAR)$/i.test(d.interval.trim())) {
          fail("E-TYPE", `Invalid bin interval ${JSON.stringify(d.interval)}.`);
        }
        const expr = `toStartOfInterval(${srcCol(col)}, INTERVAL ${d.interval.trim().toUpperCase()})`;
        addSel(expr, alias);
        groupParts.push(quote(alias));
      } else if (d.step !== undefined) {
        if (!Number.isFinite(d.step) || d.step <= 0) {
          fail("E-TYPE", `Bin step must be a positive finite number, got ${String(d.step)}.`);
        }
        const expr = `floor(${srcCol(col)} / ${d.step}) * ${d.step}`;
        addSel(expr, alias);
        groupParts.push(quote(alias));
      } else {
        addSel(srcCol(col), alias);
        groupParts.push(quote(alias));
      }
    }
  }

  for (const m of Object.values(measures)) {
    const col = assertSafeIdent(m.column ?? m.name, `Measure ${m.name}`);
    if (m.kind === "additive") {
      addSel(`sum(${srcCol(col)})`, m.name);
    } else if (m.kind === "ratio") {
      if (m.numerator && m.denominator) {
        const numCol = assertSafeIdent(m.numerator, `Ratio numerator for ${m.name}`);
        const denCol = assertSafeIdent(m.denominator, `Ratio denominator for ${m.name}`);
        const pairCond = `isNotNull(${srcCol(numCol)}) AND isNotNull(${srcCol(denCol)})`;
        addSel(`sumIf(${srcCol(numCol)}, ${pairCond})`, numCol);
        addSel(`sumIf(${srcCol(denCol)}, ${pairCond})`, denCol);
      } else {
        fail("E-ROLE", `Ratio measure ${JSON.stringify(m.name)} requires numerator and denominator columns for safe pre-aggregation.`);
      }
    } else if (m.kind === "snapshot") {
      addSel(`anyLast(${srcCol(col)})`, m.name);
    } else {
      addSel(`min(${srcCol(col)})`, `${m.name}__min`);
      addSel(`max(${srcCol(col)})`, `${m.name}__max`);
    }
  }

  if (groupParts.length > 0 || Object.keys(measures).length > 0) {
    addSel("count()", "_chdf_count");
  }

  const params: { readonly name: string; readonly type: string; readonly value: string }[] = [];
  let paramSeq = 0;
  const whereClauses: string[] = [];
  if (where && where.length > 0) {
    const compileLeaf = (c: WhereClause): string => {
      const colSql = srcCol(assertSafeIdent(c.col, "Filter column"));
      const bindVal = (v: unknown): string => {
        if (v === null || v === undefined) return "NULL";
        const pName = `_chdf_mp${paramSeq++}`;
        if (typeof v === "boolean") {
          params.push({ name: pName, type: "UInt8", value: v ? "1" : "0" });
          return `{${pName}:UInt8}`;
        }
        if (typeof v === "number") {
          if (!Number.isFinite(v)) fail("E-TYPE", `Non-finite filter value ${String(v)} in pre-agg WHERE.`);
          const typeHint = Number.isSafeInteger(v) ? "Int64" : "Float64";
          params.push({ name: pName, type: typeHint, value: String(v) });
          return `{${pName}:${typeHint}}`;
        }
        if (typeof v === "bigint") {
          const typeHint =
            v > 9_223_372_036_854_775_807n && v <= 18_446_744_073_709_551_615n
              ? "UInt64"
              : v >= -9_223_372_036_854_775_808n && v <= 9_223_372_036_854_775_807n
                ? "Int64"
                : v >= 0n
                  ? "UInt256"
                  : "Int256";
          params.push({ name: pName, type: typeHint, value: v.toString() });
          return `{${pName}:${typeHint}}`;
        }
        if (v instanceof Date) {
          if (Number.isNaN(v.getTime())) fail("E-TYPE", "Invalid Date filter value in pre-agg WHERE.");
          params.push({ name: pName, type: "DateTime64(3, 'UTC')", value: String(v.getTime()) });
          return `{${pName}:DateTime64(3, 'UTC')}`;
        }
        if (isDateValue(v)) {
          params.push({ name: pName, type: "Date32", value: String(v.days) });
          return `{${pName}:Date32}`;
        }
        if (isInstantValue(v)) {
          const typeHint = `DateTime64(${v.precision}, 'UTC')`;
          params.push({ name: pName, type: typeHint, value: v.ticks.toString() });
          return `{${pName}:${typeHint}}`;
        }
        if (isDecimalValue(v)) {
          const typeHint = `Decimal(38, ${v.scale})`;
          params.push({ name: pName, type: typeHint, value: v.toString() });
          return `{${pName}:${typeHint}}`;
        }
        params.push({ name: pName, type: "String", value: String(v) });
        return `{${pName}:String}`;
      };
      switch (c.op) {
        case "eq": return `${colSql} = ${bindVal(c.value)}`;
        case "ne": return `${colSql} != ${bindVal(c.value)}`;
        case "gt": return `${colSql} > ${bindVal(c.value)}`;
        case "gte": return `${colSql} >= ${bindVal(c.value)}`;
        case "lt": return `${colSql} < ${bindVal(c.value)}`;
        case "lte": return `${colSql} <= ${bindVal(c.value)}`;
        case "isNull": return `${colSql} IS NULL`;
        case "notNull": return `${colSql} IS NOT NULL`;
        case "in": {
          const vals = c.values ?? [];
          if (!vals.length) return "0 = 1";
          return `${colSql} IN (${vals.map(bindVal).join(", ")})`;
        }
        case "notIn": {
          const vals = c.values ?? [];
          if (!vals.length) return "1 = 1";
          return `${colSql} NOT IN (${vals.map(bindVal).join(", ")})`;
        }
        case "between":
          return `${colSql} BETWEEN ${bindVal(c.low)} AND ${bindVal(c.high)}`;
        case "contains":
          return `position(${colSql}, ${bindVal(c.value)}) > 0`;
        case "icontains":
          return `positionCaseInsensitive(${colSql}, ${bindVal(c.value)}) > 0`;
        case "startsWith":
          return `startsWith(${colSql}, ${bindVal(c.value)})`;
        case "endsWith":
          return `endsWith(${colSql}, ${bindVal(c.value)})`;
        default:
          fail("E-CAPABILITY", `Pre-agg filter op ${JSON.stringify(c.op)} is not supported.`);
      }
    };
    const compileExpr = (e: WhereExpr, depth: number): string => {
      if (depth > MAX_WHERE_DEPTH) fail("E-BUDGET", "Filter nesting depth exceeds limit.");
      if ("and" in e) return `(${e.and.map((x) => compileExpr(x, depth + 1)).join(" AND ") || "1 = 1"})`;
      if ("or" in e) return `(${e.or.map((x) => compileExpr(x, depth + 1)).join(" OR ") || "0 = 1"})`;
      if ("not" in e) return `NOT (${compileExpr(e.not, depth + 1)})`;
      return compileLeaf(e);
    };
    for (const w of where) whereClauses.push(compileExpr(w, 0));
  }

  const colsClause = selectParts.length > 0 ? selectParts.join(", ") : "*";
  const whereClause = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(" AND ")}` : "";
  const groupClause = groupParts.length > 0 ? ` GROUP BY ${groupParts.join(", ")}` : "";
  const sql = `SELECT ${colsClause} FROM ${fqTable} AS _chdf_s${whereClause}${groupClause} LIMIT ${maxRows} SETTINGS readonly = 1`;
  return { sql, params };
}

function compareScalar(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  const na = toFiniteNumber(a);
  const nb = toFiniteNumber(b);
  if (na !== null && nb !== null && typeof a !== "string" && typeof b !== "string") return na - nb;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function isRepeatingQuantifierAt(pat: string, pos: number): { readonly repeating: boolean; readonly end: number } {
  const ch = pat[pos];
  if (ch === "+" || ch === "*") {
    const end = pat[pos + 1] === "?" ? pos + 2 : pos + 1;
    return { repeating: true, end };
  }
  if (ch === "?") {
    const end = pat[pos + 1] === "?" ? pos + 2 : pos + 1;
    return { repeating: false, end };
  }
  if (ch === "{") {
    const m = /^\{(\d+)(?:,(\d*))?\}\??/.exec(pat.slice(pos));
    if (m) {
      const min = Number(m[1]);
      const hasComma = m[0].includes(",");
      const maxStr = m[2];
      const repeating = hasComma ? (maxStr === "" || Number(maxStr) > 1) : min > 1;
      return { repeating, end: pos + m[0].length };
    }
  }
  return { repeating: false, end: pos };
}

function compileSafeRegex(pat: string): RegExp {
  if (pat.length > 256) {
    fail("E-BUDGET", "Regex pattern exceeds maximum length (256).");
  }
  // Reject backreferences and lookarounds which are non-linear or unsupported across engines.
  let inClass = false;
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]!;
    if (ch === "\\") {
      const next = pat[i + 1];
      if (!inClass && next !== undefined && next >= "1" && next <= "9") {
        fail("E-VALUE", "Unsafe regex pattern rejected (backreferences are not allowed).");
      }
      i++;
      continue;
    }
    if (ch === "[") { inClass = true; continue; }
    if (ch === "]") { inClass = false; continue; }
    if (!inClass && ch === "(" && pat[i + 1] === "?" && (pat[i + 2] === "=" || pat[i + 2] === "!" || pat[i + 2] === "<")) {
      fail("E-VALUE", "Unsafe regex pattern rejected (lookaround assertions are not allowed).");
    }
  }
  // Structural nested-quantifier and quantified-alternation ReDoS guard.
  const stack: { hasQuantifier: boolean; hasAlternation: boolean }[] = [];
  inClass = false;
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]!;
    if (ch === "\\") { i++; continue; }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") { inClass = true; continue; }
    if (ch === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1]!.hasAlternation = true;
      continue;
    }
    if (ch === ")") {
      const grp = stack.pop();
      if (!grp) continue;
      const q = isRepeatingQuantifierAt(pat, i + 1);
      if (q.repeating) {
        if (grp.hasQuantifier || grp.hasAlternation) {
          fail("E-VALUE", "Unsafe regex pattern rejected (catastrophic backtracking / ReDoS risk).");
        }
        if (stack.length > 0) stack[stack.length - 1]!.hasQuantifier = true;
      } else if (grp.hasQuantifier && stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      if (q.end > i + 1) i = q.end - 1;
      continue;
    }
    if (ch === "+" || ch === "*" || ch === "{") {
      const q = isRepeatingQuantifierAt(pat, i);
      if (q.repeating && stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      if (q.end > i) {
        // Reject stacked quantifiers directly following another quantifier.
        const nextCh = pat[q.end];
        if (nextCh === "+" || nextCh === "*" || nextCh === "{") {
          fail("E-VALUE", "Unsafe regex pattern rejected (chained quantifiers).");
        }
        i = q.end - 1;
      }
    }
  }
  try {
    return new RegExp(pat);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    fail("E-VALUE", `Invalid regex pattern ${JSON.stringify(pat)}: ${msg}`);
  }
}

function evalWhereClause3vl(row: Readonly<Record<string, unknown>>, clause: WhereClause): boolean | null {
  const val = Object.prototype.hasOwnProperty.call(row, clause.col) ? row[clause.col] : undefined;
  const valNull = val === null || val === undefined;
  switch (clause.op) {
    case "isNull": return valNull;
    case "notNull": return !valNull;
    case "eq":
      if (valNull || clause.value === null || clause.value === undefined) return null;
      return compareScalar(val, clause.value) === 0;
    case "ne":
      if (valNull || clause.value === null || clause.value === undefined) return null;
      return compareScalar(val, clause.value) !== 0;
    case "gt":
      if (valNull || clause.value === null || clause.value === undefined) return null;
      return compareScalar(val, clause.value) > 0;
    case "gte":
      if (valNull || clause.value === null || clause.value === undefined) return null;
      return compareScalar(val, clause.value) >= 0;
    case "lt":
      if (valNull || clause.value === null || clause.value === undefined) return null;
      return compareScalar(val, clause.value) < 0;
    case "lte":
      if (valNull || clause.value === null || clause.value === undefined) return null;
      return compareScalar(val, clause.value) <= 0;
    case "in": {
      if (!Array.isArray(clause.values) || clause.values.length === 0) return false;
      if (valNull) return null;
      let sawNull = false;
      for (const cand of clause.values) {
        if (cand === null || cand === undefined) { sawNull = true; continue; }
        if (compareScalar(val, cand) === 0) return true;
      }
      return sawNull ? null : false;
    }
    case "notIn": {
      if (!Array.isArray(clause.values) || clause.values.length === 0) return valNull ? null : true;
      if (valNull) return null;
      let sawNull = false;
      for (const cand of clause.values) {
        if (cand === null || cand === undefined) { sawNull = true; continue; }
        if (compareScalar(val, cand) === 0) return false;
      }
      return sawNull ? null : true;
    }
    case "between":
      if (valNull || clause.low === null || clause.low === undefined || clause.high === null || clause.high === undefined) return null;
      return compareScalar(val, clause.low) >= 0 && compareScalar(val, clause.high) <= 0;
    case "contains":
      if (valNull || clause.value === null || clause.value === undefined) return null;
      return typeof val === "string" && val.includes(String(clause.value));
    case "icontains":
      if (valNull || clause.value === null || clause.value === undefined) return null;
      return typeof val === "string" && val.toLowerCase().includes(String(clause.value).toLowerCase());
    case "startsWith":
      if (valNull || clause.value === null || clause.value === undefined) return null;
      return typeof val === "string" && val.startsWith(String(clause.value));
    case "endsWith":
      if (valNull || clause.value === null || clause.value === undefined) return null;
      return typeof val === "string" && val.endsWith(String(clause.value));
    case "like": {
      const rawPat = String(clause.value ?? "");
      if (rawPat.length > 256) fail("E-BUDGET", "LIKE pattern exceeds maximum length (256).");
      if (valNull) return null;
      if (typeof val !== "string") return false;
      const collapsed = rawPat.replace(/%+/g, "%");
      const pattern = collapsed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".");
      return new RegExp(`^${pattern}$`, "s").test(val);
    }
    case "ilike": {
      const rawPat = String(clause.value ?? "");
      if (rawPat.length > 256) fail("E-BUDGET", "ILIKE pattern exceeds maximum length (256).");
      if (valNull) return null;
      if (typeof val !== "string") return false;
      const collapsed = rawPat.replace(/%+/g, "%");
      const pattern = collapsed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".");
      return new RegExp(`^${pattern}$`, "is").test(val);
    }
    case "matches": {
      const pat = String(clause.value ?? "");
      const re = compileSafeRegex(pat);
      if (valNull) return null;
      if (typeof val !== "string") return false;
      return re.test(val);
    }
    default:
      return false;
  }
}

function evalWhereExpr3vl(row: Readonly<Record<string, unknown>>, expr: WhereExpr, depth = 0): boolean | null {
  if (depth > MAX_WHERE_DEPTH) fail("E-BUDGET", "Filter nesting depth exceeds limit.");
  if ("and" in expr) {
    let sawNull = false;
    for (const sub of expr.and) {
      const v = evalWhereExpr3vl(row, sub, depth + 1);
      if (v === false) return false;
      if (v === null) sawNull = true;
    }
    return sawNull ? null : true;
  }
  if ("or" in expr) {
    let sawNull = false;
    for (const sub of expr.or) {
      const v = evalWhereExpr3vl(row, sub, depth + 1);
      if (v === true) return true;
      if (v === null) sawNull = true;
    }
    return sawNull ? null : false;
  }
  if ("not" in expr) {
    const v = evalWhereExpr3vl(row, expr.not, depth + 1);
    return v === null ? null : !v;
  }
  return evalWhereClause3vl(row, expr);
}

function matchWhereExpr(row: Readonly<Record<string, unknown>>, expr: WhereExpr, depth = 0): boolean {
  return evalWhereExpr3vl(row, expr, depth) === true;
}

function normalizeFilterInput(filter: MosaicQuery["filter"]): readonly WhereExpr[] {
  if (!filter) return [];
  if (Array.isArray(filter)) return filter as readonly WhereExpr[];
  if (isPlainRecord(filter)) {
    const out: WhereExpr[] = [];
    for (const [col, val] of Object.entries(filter)) {
      if (FORBIDDEN_KEYS.has(col)) fail("E-TYPE", `Forbidden filter column ${JSON.stringify(col)}.`);
      if (val === undefined) continue;
      if (val === null) out.push({ col, op: "isNull" });
      else if (Array.isArray(val)) out.push({ col, op: "in", values: val });
      else out.push({ col, op: "eq", value: val });
    }
    return out;
  }
  fail("E-TYPE", "Mosaic filter must be a WhereExpr[] array or equality map.");
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let inSingle = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inSingle) {
      if (ch === "'" && input[i + 1] === "'") i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      const seg = input.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function hasForbiddenSqlFragmentOutsideQuotes(sql: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (inSingle) {
      if (ch === "'" && sql[i + 1] === "'") { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && sql[i + 1] === '"') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === "`" && sql[i + 1] === "`") { i++; continue; }
      if (ch === "`") inBacktick = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "`") { inBacktick = true; continue; }
    if (ch === ";") return true;
    if (ch === "-" && sql[i + 1] === "-") return true;
    if (ch === "/" && sql[i + 1] === "*") return true;
    if (ch === "*" && sql[i + 1] === "/") return true;
  }
  return inSingle || inDouble || inBacktick;
}

function splitWhereAnd(input: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let pendingBetweenAnd = false;

  const isIdentChar = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_$]/.test(c);

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inSingle) {
      if (ch === "'" && input[i + 1] === "'") { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && input[i + 1] === '"') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === "`" && input[i + 1] === "`") { i++; continue; }
      if (ch === "`") inBacktick = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "`") { inBacktick = true; continue; }
    if (ch === "(") { depth++; continue; }
    if (ch === ")") {
      depth--;
      if (depth < 0) fail("E-IR", "Unbalanced closing parenthesis in WHERE clause.");
      continue;
    }
    if (depth === 0 && /[A-Za-z_]/.test(ch) && !isIdentChar(input[i - 1])) {
      let end = i + 1;
      while (end < input.length && isIdentChar(input[end])) end++;
      const word = input.slice(i, end).toUpperCase();
      if (word === "BETWEEN") {
        pendingBetweenAnd = true;
      } else if (word === "AND") {
        if (pendingBetweenAnd) {
          pendingBetweenAnd = false;
        } else {
          const seg = input.slice(start, i).trim();
          if (seg) parts.push(seg);
          start = end;
        }
      }
      i = end - 1;
    }
  }
  if (inSingle || inDouble || inBacktick || depth !== 0) {
    fail("E-IR", "Unbalanced quote or parenthesis in WHERE clause.");
  }
  const tail = input.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function unquoteIdent(tok: string): string {
  const t = tok.trim();
  if ((t.startsWith("`") && t.endsWith("`")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1).replace(/``/g, "`").replace(/""/g, '"');
  }
  return t;
}

function parseSqlLiteral(tok: string): unknown {
  const t = tok.trim();
  if (/^NULL$/i.test(t)) return null;
  if (/^TRUE$/i.test(t)) return true;
  if (/^FALSE$/i.test(t)) return false;
  if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
  fail("E-IR", `Unsupported SQL literal ${JSON.stringify(t)} in read-only Mosaic query.`);
}

function parseSimpleMosaicSql(rawSql: string): {
  readonly filters: readonly WhereExpr[];
  readonly groupBy: readonly string[];
  readonly measures: readonly { readonly name: string; readonly agg?: MosaicAggOp; readonly column?: string }[];
  readonly selectCols: readonly { readonly col: string; readonly alias: string }[];
  readonly selectStar: boolean;
  readonly orderBy: readonly { readonly by: string; readonly dir: "asc" | "desc" }[];
  readonly limit?: number;
  readonly offset?: number;
} {
  const sql = rawSql.trim();
  if (!sql) fail("E-IR", "Empty SQL passed to Mosaic connector.");
  if (MUTATING_SQL_RE.test(sql)) {
    fail("E-LAW", "Mosaic connector is strictly read-only and rejects DDL/DML statements (L8).");
  }
  if (hasForbiddenSqlFragmentOutsideQuotes(sql)) {
    fail("E-IR", "Mosaic connector rejects multi-statement SQL, unclosed quotes, and SQL comments (L8).");
  }
  if (/\(\s*SELECT\b/i.test(sql) || /\bUNION\b/i.test(sql)) {
    fail("E-CAPABILITY", "Mosaic local cube parser supports single-table SELECT without subqueries or UNION.");
  }
  const m = /^SELECT\s+([\s\S]+?)\s+FROM\s+([`"A-Za-z0-9_$.]+)(?:\s+WHERE\s+([\s\S]+?))?(?:\s+GROUP\s+BY\s+([\s\S]+?))?(?:\s+ORDER\s+BY\s+([\s\S]+?))?(?:\s+LIMIT\s+(\d+)(?:\s+OFFSET\s+(\d+))?)?$/i.exec(sql);
  if (!m) {
    fail("E-CAPABILITY", `Unsupported SQL shape in Mosaic local cube query: ${sql}`);
  }
  const selectRaw = m[1]!;
  const whereRaw = m[3];
  const groupRaw = m[4];
  const orderRaw = m[5];
  const limit = m[6] !== undefined ? Number(m[6]) : undefined;
  const offset = m[7] !== undefined ? Number(m[7]) : undefined;

  const selectCols: { readonly col: string; readonly alias: string }[] = [];
  let selectStar = false;
  const measures: { readonly name: string; readonly agg?: MosaicAggOp; readonly column?: string }[] = [];
  for (const item of splitTopLevelCommas(selectRaw)) {
    const aliasMatch = /^([\s\S]+?)\s+AS\s+([`"A-Za-z0-9_$]+)$/i.exec(item);
    const exprText = (aliasMatch ? aliasMatch[1]! : item).trim();
    const alias = aliasMatch ? unquoteIdent(aliasMatch[2]!) : undefined;
    if (exprText === "*") {
      selectStar = true;
      continue;
    }
    const aggMatch = /^(sum|avg|mean|min|max|count|first|last)\s*\(\s*(\*|[`"A-Za-z0-9_$.]+)\s*\)$/i.exec(exprText);
    if (aggMatch) {
      const op = aggMatch[1]!.toLowerCase() as MosaicAggOp;
      const arg = aggMatch[2]! === "*" ? "*" : unquoteIdent(aggMatch[2]!);
      const name = alias ?? (arg === "*" ? "count" : `${op}_${arg}`);
      measures.push({ name, agg: op === "avg" ? "mean" : op, ...(arg !== "*" ? { column: arg } : {}) });
    } else {
      const col = unquoteIdent(exprText);
      assertSafeIdent(col, "SELECT column");
      const outName = alias !== undefined ? assertSafeIdent(alias, "SELECT alias") : col;
      selectCols.push({ col, alias: outName });
    }
  }

  const filters: WhereExpr[] = [];
  if (whereRaw) {
    const parts = splitWhereAnd(whereRaw);
    for (const part of parts) {
      let p = part.trim();
      while (p.startsWith("(") && p.endsWith(")")) {
        const inner = p.slice(1, -1).trim();
        let d = 0;
        let inS = false;
        let ok = true;
        for (let i = 0; i < inner.length; i++) {
          const ch = inner[i]!;
          if (inS) {
            if (ch === "'" && inner[i + 1] === "'") { i++; continue; }
            if (ch === "'") inS = false;
            continue;
          }
          if (ch === "'") { inS = true; continue; }
          if (ch === "(") d++;
          else if (ch === ")") { d--; if (d < 0) { ok = false; break; } }
        }
        if (ok && d === 0 && !inS) p = inner;
        else break;
      }
      const nullM = /^([`"A-Za-z0-9_$.]+)\s+IS\s+(NOT\s+)?NULL$/i.exec(p);
      if (nullM) {
        filters.push({ col: assertSafeIdent(unquoteIdent(nullM[1]!), "WHERE column"), op: nullM[2] ? "notNull" : "isNull" });
        continue;
      }
      const btwM = /^([`"A-Za-z0-9_$.]+)\s+(NOT\s+)?BETWEEN\s+('(?:''|[^'])*'|-?\d+(?:\.\d+)?)\s+AND\s+('(?:''|[^'])*'|-?\d+(?:\.\d+)?)$/i.exec(p);
      if (btwM) {
        const btwClause: WhereClause = {
          col: assertSafeIdent(unquoteIdent(btwM[1]!), "WHERE column"),
          op: "between",
          low: parseSqlLiteral(btwM[3]!),
          high: parseSqlLiteral(btwM[4]!),
        };
        filters.push(btwM[2] ? { not: btwClause } : btwClause);
        continue;
      }
      const inM = /^([`"A-Za-z0-9_$.]+)\s+(NOT\s+)?IN\s*\(([\s\S]+)\)$/i.exec(p);
      if (inM) {
        const vals = splitTopLevelCommas(inM[3]!).map(parseSqlLiteral);
        filters.push({
          col: assertSafeIdent(unquoteIdent(inM[1]!), "WHERE column"),
          op: inM[2] ? "notIn" : "in",
          values: vals,
        });
        continue;
      }
      const cmpM = /^([`"A-Za-z0-9_$.]+)\s*(=|!=|<>|>=|<=|>|<)\s*('(?:''|[^'])*'|-?\d+(?:\.\d+)?|true|false|NULL)$/i.exec(p);
      if (cmpM) {
        const opMap: Readonly<Record<string, WhereOp>> = { "=": "eq", "!=": "ne", "<>": "ne", ">": "gt", ">=": "gte", "<": "lt", "<=": "lte" };
        filters.push({
          col: assertSafeIdent(unquoteIdent(cmpM[1]!), "WHERE column"),
          op: opMap[cmpM[2]!]!,
          value: parseSqlLiteral(cmpM[3]!),
        });
        continue;
      }
      fail("E-CAPABILITY", `Unsupported WHERE predicate in Mosaic local cube query: ${p}`);
    }
  }

  const groupBy = groupRaw
    ? splitTopLevelCommas(groupRaw).map((g) => assertSafeIdent(unquoteIdent(g), "GROUP BY column"))
    : [];

  const orderBy = orderRaw
    ? splitTopLevelCommas(orderRaw).map((o) => {
        const om = /^([`"A-Za-z0-9_$.]+)(?:\s+(ASC|DESC))?$/i.exec(o.trim());
        if (!om) fail("E-IR", `Invalid ORDER BY item ${JSON.stringify(o)}.`);
        return {
          by: assertSafeIdent(unquoteIdent(om[1]!), "ORDER BY column"),
          dir: om[2]?.toUpperCase() === "DESC" ? ("desc" as const) : ("asc" as const),
        };
      })
    : [];

  return {
    filters,
    groupBy,
    measures,
    selectCols,
    selectStar,
    orderBy,
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
  };
}

function aggregateGroup(
  rows: readonly Readonly<Record<string, unknown>>[],
  measureSpec: HybridPreaggMeasureSpec | undefined,
  requestedAgg: MosaicAggOp | undefined,
  targetCol: string,
  timeColumn: string | undefined,
): number | null {
  const kind = measureSpec?.kind;
  const col = measureSpec?.column ?? targetCol;

  // Enforce Measure.kind re-aggregation safety (uwdata/mosaic#1452, §8.1, S21).
  if (kind === "ratio") {
    if (requestedAgg === "min" || requestedAgg === "max" || requestedAgg === "count") {
      // Non-rollup ops allowed on ratios.
    } else {
      const numCol = measureSpec?.numerator;
      const denCol = measureSpec?.denominator;
      if (!numCol || !denCol) {
        fail("E-ROLE", `Cannot naively ${requestedAgg ?? "aggregate"} ratio measure ${JSON.stringify(measureSpec?.name ?? targetCol)} without numerator/denominator columns.`);
      }
      const hasNum = rows.length === 0 || rows.some((r) => Object.prototype.hasOwnProperty.call(r, numCol));
      const hasDen = rows.length === 0 || rows.some((r) => Object.prototype.hasOwnProperty.call(r, denCol));
      if (!hasNum || !hasDen) {
        fail("E-ROLE", `Cannot re-aggregate ratio measure ${JSON.stringify(measureSpec?.name ?? targetCol)}: missing ${!hasNum ? numCol : denCol} in pre-aggregated cube.`);
      }
      // S21: pair numerator and denominator per row so rows with NULL numerator or denominator never skew the ratio.
      let sumNum = 0;
      let sumDen = 0;
      let pairCount = 0;
      for (const r of rows) {
        const nv = toFiniteNumber(r[numCol]);
        const dv = toFiniteNumber(r[denCol]);
        if (nv !== null && dv !== null) {
          sumNum += nv;
          sumDen += dv;
          pairCount++;
        }
      }
      if (pairCount === 0 || sumDen === 0) return null;
      return (sumNum / sumDen) * (measureSpec?.scale ?? 1);
    }
  }

  if (kind === "nonAdditive") {
    if (requestedAgg === undefined || requestedAgg === "sum" || requestedAgg === "mean" || requestedAgg === "avg") {
      fail("E-ROLE", `Cannot ${requestedAgg ?? "sum"} non-additive measure ${JSON.stringify(measureSpec?.name ?? targetCol)} across bins (use min, max, count, first, or last).`);
    }
  }

  if (kind === "snapshot" && (requestedAgg === undefined || requestedAgg === "sum")) {
    if (timeColumn && rows.length > 1) {
      const distinctTimes = new Set(rows.map((r) => String(r[timeColumn] ?? "")));
      if (distinctTimes.size > 1) {
        fail("E-ROLE", `Cannot sum snapshot measure ${JSON.stringify(measureSpec?.name ?? targetCol)} across ${distinctTimes.size} time bins on ${JSON.stringify(timeColumn)} (use last, first, or mean).`);
      }
    } else if (rows.length > 1 && !timeColumn) {
      fail("E-ROLE", `Cannot sum snapshot measure ${JSON.stringify(measureSpec?.name ?? targetCol)} across ${rows.length} rows without a single-time filter (use last, first, or mean).`);
    }
  }

  const effectiveAgg: MosaicAggOp =
    requestedAgg ?? (kind === "snapshot" ? "last" : kind === "nonAdditive" ? "min" : "sum");

  if (effectiveAgg === "count") {
    if (col === "*" || col === "_chdf_count") {
      return rows.reduce((acc, r) => acc + (toFiniteNumber(r["_chdf_count"]) ?? 1), 0);
    }
    return rows.filter((r) => r[col] !== null && r[col] !== undefined).length;
  }

  const ordered =
    (effectiveAgg === "first" || effectiveAgg === "last") && timeColumn
      ? [...rows].sort((a, b) => compareScalar(a[timeColumn], b[timeColumn]))
      : rows;

  if (effectiveAgg === "first") {
    for (const r of ordered) {
      const n = toFiniteNumber(r[col]);
      if (n !== null) return n;
    }
    return null;
  }
  if (effectiveAgg === "last") {
    for (let i = ordered.length - 1; i >= 0; i--) {
      const n = toFiniteNumber(ordered[i]![col]);
      if (n !== null) return n;
    }
    return null;
  }

  const nums: number[] = [];
  for (const r of rows) {
    const valKey =
      kind === "nonAdditive" && effectiveAgg === "min" && Object.prototype.hasOwnProperty.call(r, `${col}__min`)
        ? `${col}__min`
        : kind === "nonAdditive" && effectiveAgg === "max" && Object.prototype.hasOwnProperty.call(r, `${col}__max`)
          ? `${col}__max`
          : col;
    const n = toFiniteNumber(r[valKey]);
    if (n !== null) nums.push(n);
  }
  if (nums.length === 0) return null;
  if (effectiveAgg === "min") return Math.min(...nums);
  if (effectiveAgg === "max") return Math.max(...nums);
  if (effectiveAgg === "mean" || effectiveAgg === "avg") {
    return nums.reduce((a, b) => a + b, 0) / nums.length;
  }
  return nums.reduce((a, b) => a + b, 0);
}

function buildArrowTableLike(rows: readonly Readonly<Record<string, unknown>>[]): MosaicArrowTableLike {
  const first = rows[0];
  const colNames = first ? Object.keys(first) : [];
  const colsMeta = Object.freeze(colNames.map((name) => Object.freeze({ name, typeText: "Dynamic" })));
  return Object.freeze({
    numRows: rows.length,
    numCols: colNames.length,
    columns: colsMeta,
    getChild: (name: string) => rows.map((r) => (Object.prototype.hasOwnProperty.call(r, name) ? r[name] : null)),
    toArray: () => rows,
  });
}

function executeLocalCubeQuery(
  rows: readonly Readonly<Record<string, unknown>>[],
  measuresMap: Readonly<Record<string, HybridPreaggMeasureSpec>>,
  timeColumn: string | undefined,
  q: MosaicQuery,
  defaultArrowFormat: "ipc" | "table",
): { readonly result: unknown; readonly resultRows: readonly Readonly<Record<string, unknown>>[] } {
  const qType = q.type ?? "json";
  if (qType === "exec") {
    if (typeof q.sql === "string" && MUTATING_SQL_RE.test(q.sql)) {
      fail("E-LAW", "Mosaic connector is strictly read-only and rejects DDL/DML statements (L8).");
    }
    return { result: undefined, resultRows: [] };
  }

  let filters = normalizeFilterInput(q.filter);
  let groupBy = q.groupBy ?? [];
  let measures = q.measures ?? [];
  let orderBy = q.orderBy ?? [];
  let limit = q.limit;
  let offset = q.offset ?? 0;
  let selectCols: readonly { readonly col: string; readonly alias: string }[] = [];
  let selectStar = false;

  if (typeof q.sql === "string" && q.sql.trim() !== "") {
    const parsed = parseSimpleMosaicSql(q.sql);
    filters = [...parsed.filters, ...filters];
    if (!groupBy.length) groupBy = parsed.groupBy;
    if (!measures.length) measures = parsed.measures;
    if (!orderBy.length) orderBy = parsed.orderBy;
    if (limit === undefined) limit = parsed.limit;
    if (offset === 0 && parsed.offset !== undefined) offset = parsed.offset;
    selectCols = parsed.selectCols;
    selectStar = parsed.selectStar;
  }

  const filtered = filters.length > 0 ? rows.filter((r) => filters.every((f) => matchWhereExpr(r, f))) : [...rows];
  const aliasToSource = new Map<string, string>();
  const sourceToAlias = new Map<string, string>();
  for (const sc of selectCols) {
    aliasToSource.set(sc.alias, sc.col);
    sourceToAlias.set(sc.col, sc.alias);
  }

  let outRows: Record<string, unknown>[];
  if (groupBy.length > 0 || measures.length > 0) {
    const buckets = new Map<string, Record<string, unknown>[]>();
    if (groupBy.length === 0) {
      buckets.set("", filtered);
    } else {
      for (const r of filtered) {
        const key = JSON.stringify(groupBy.map((g) => r[g] ?? null));
        let b = buckets.get(key);
        if (!b) {
          b = [];
          buckets.set(key, b);
        }
        b.push(r);
      }
    }
    outRows = [];
    for (const bucketRows of buckets.values()) {
      const sample = bucketRows[0] ?? {};
      const rec: Record<string, unknown> = {};
      for (const g of groupBy) {
        const outKey = sourceToAlias.get(g) ?? g;
        rec[outKey] = sample[g] ?? null;
      }
      for (const m of measures) {
        if (typeof m === "string") {
          const spec = measuresMap[m];
          rec[m] = aggregateGroup(bucketRows, spec, undefined, m, timeColumn);
        } else {
          const spec = measuresMap[m.name] ?? (m.column ? measuresMap[m.column] : undefined);
          rec[m.name] = aggregateGroup(bucketRows, spec, m.agg, m.column ?? m.name, timeColumn);
        }
      }
      outRows.push(rec);
    }
  } else {
    outRows = filtered;
  }

  if (orderBy.length > 0) {
    const normOrder = orderBy.map((o) =>
      typeof o === "string"
        ? { by: o.replace(/^-/, ""), dir: o.startsWith("-") ? ("desc" as const) : ("asc" as const) }
        : { by: o.by, dir: o.dir ?? "asc" },
    );
    const readSortVal = (row: Readonly<Record<string, unknown>>, by: string): unknown => {
      if (Object.prototype.hasOwnProperty.call(row, by)) return row[by];
      const srcCol = aliasToSource.get(by);
      if (srcCol !== undefined && Object.prototype.hasOwnProperty.call(row, srcCol)) return row[srcCol];
      const aliased = sourceToAlias.get(by);
      if (aliased !== undefined && Object.prototype.hasOwnProperty.call(row, aliased)) return row[aliased];
      return undefined;
    };
    outRows = [...outRows].sort((a, b) => {
      for (const item of normOrder) {
        const cmp = compareScalar(readSortVal(a, item.by), readSortVal(b, item.by));
        if (cmp !== 0) return item.dir === "desc" ? -cmp : cmp;
      }
      return 0;
    });
  }

  if (groupBy.length === 0 && measures.length === 0 && selectCols.length > 0 && !selectStar) {
    outRows = outRows.map((r) => {
      const proj: Record<string, unknown> = {};
      for (const sc of selectCols) {
        proj[sc.alias] = Object.prototype.hasOwnProperty.call(r, sc.col) ? r[sc.col] : null;
      }
      return proj;
    });
  }

  if (offset > 0 || limit !== undefined) {
    outRows = outRows.slice(offset, limit !== undefined ? offset + limit : undefined);
  }

  if (qType === "arrow") {
    const mode = q.arrowFormat ?? defaultArrowFormat;
    if (mode === "table") {
      return { result: buildArrowTableLike(outRows), resultRows: outRows };
    }
    const arrow = getArrowCodec();
    if (!arrow) {
      fail("E-CAPABILITY", 'Mosaic query({ type: "arrow" }) requires @chdf/chdf/arrow to be imported.', {
        suggestion: 'Import "@chdf/chdf/arrow" or pass { arrowFormat: "table" } / { type: "json" }.',
      });
    }
    const tbl = toLocal(outRows).collect();
    return { result: arrow.encode(tbl), resultRows: outRows };
  }

  return { result: outRows, resultRows: outRows };
}

/**
 * Create a zero-dependency structural `@uwdata/mosaic-core` Connector backed by a single
 * read-only pre-aggregated ClickHouse cube hydrated into `toLocal()` (solving `uwdata/mosaic#1452`, ADR 0249).
 */
export const createHybridPreaggConnector: (
  source: HybridPreaggSource,
  options?: HybridPreaggOptions,
) => HybridPreaggConnector = /* @__PURE__ */ takes(
  "createHybridPreaggConnector",
  "2 table queryId params dimensions measures timeColumn where maxCubeRows arrowFormat",
  (source: HybridPreaggSource, options: HybridPreaggOptions = {}): HybridPreaggConnector => {
    const maxCubeRows = options.maxCubeRows ?? 100_000;
    if (!Number.isSafeInteger(maxCubeRows) || maxCubeRows < 1) {
      fail("E-TYPE", `createHybridPreaggConnector({ maxCubeRows }) must be a positive integer, got ${String(maxCubeRows)}.`);
    }
    const defaultArrowFormat = options.arrowFormat ?? "ipc";

    let extractedRoleMeasures: Readonly<Record<string, Measure>> | undefined;
    let timeColumn = options.timeColumn;
    if (isFrame(source)) {
      const roles = source.roles().roles;
      extractedRoleMeasures = roles.measures as Readonly<Record<string, Measure>> | undefined;
      timeColumn ??= roles.eventTime;
    } else if (source && typeof source === "object" && "frame" in source && isFrame((source as { frame: unknown }).frame)) {
      const roles = (source as { frame: Frame<any> }).frame.roles().roles;
      extractedRoleMeasures = roles.measures as Readonly<Record<string, Measure>> | undefined;
      timeColumn ??= roles.eventTime;
    }

    const measureMeta = normalizeMeasureMap(options.measures, extractedRoleMeasures);
    const dimNames = Object.freeze(
      (options.dimensions ?? []).map((d) => (typeof d === "string" ? d : (d.alias ?? d.column))),
    );

    let cachedRows: Record<string, unknown>[] | undefined;
    let cachedLocal: LocalFrame<any> | undefined;
    let cachedMeta: HybridPreaggCubeMeta | undefined;
    let remoteQueries = 0;
    let localQueries = 0;
    let lastLocalMs = 0;

    const loadRowsFromSource = async (): Promise<{ readonly rows: Record<string, unknown>[]; readonly sourceSql?: string; readonly usedRemote: boolean }> => {
      if (Array.isArray(source)) {
        const rows = source.slice(0, maxCubeRows).map((r) => normalizeRow(r as Readonly<Record<string, unknown>>));
        return { rows, usedRemote: false };
      }
      if (isTableLike(source)) {
        return { rows: rowsFromTable(source).slice(0, maxCubeRows), usedRemote: false };
      }
      if (isLocalFrameLike(source)) {
        const tbl = source.limit(maxCubeRows).collect();
        return { rows: rowsFromTable(tbl), usedRemote: false };
      }
      if (isSealedClientLike(source)) {
        const qid = options.queryId;
        if (!qid) fail("E-TYPE", "createHybridPreaggConnector(sealedClient, { queryId }) requires queryId.");
        const tbl = await source.run(qid, options.params);
        return { rows: rowsFromTable(tbl).slice(0, maxCubeRows), usedRemote: true };
      }
      if (isConnectionLike(source)) {
        const tblName = options.table;
        if (!tblName) fail("E-TYPE", "createHybridPreaggConnector(conn, { table }) requires table name.");
        const { sql, params: boundParams } = buildPreaggSql(tblName, options.dimensions ?? [], measureMeta, maxCubeRows, options.where);
        const transport = connectionTransport(source as object);
        if (transport) {
          const cleanSql = sql.replace(/\s+SETTINGS\s+readonly\s*=\s*1$/i, "");
          const resp = await transport.execute({
            queryId: randomQueryId("chdf-mosaic"),
            small: true,
            query: {
              sql: cleanSql,
              wireSql: `${cleanSql}\nFORMAT RowBinaryWithNamesAndTypes`,
              params: boundParams,
              unbound: [],
              schema: [],
              codec: "row_binary",
              settings: [["readonly", "1"]],
              planHash: "mosaicPreagg",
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
          const chunks: Uint8Array[] = [];
          for await (const chunk of resp.batches) chunks.push(chunk);
          const bytes = concatBytes(chunks);
          const meta: ResultMeta = Object.freeze({
            queryId: "mosaic",
            planHash: "mosaicPreagg",
            complete: true,
            order: "arbitrary",
            approximate: Object.freeze([]),
            cache: "none",
            advice: Object.freeze([]),
            ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
          });
          const tbl = decodeRowBinary(bytes, meta);
          return { rows: rowsFromTable(tbl), sourceSql: sql, usedRemote: true };
        }
        const connAny = source as {
          queryBindAsync?(q: string, params: Readonly<Record<string, unknown>>, opts?: { readonly format?: string }): Promise<unknown>;
          queryAsync?(q: string, opts?: { readonly format?: string; readonly params?: Readonly<Record<string, unknown>> }): Promise<unknown>;
          raw?(q: string, opts?: { readonly format?: string; readonly params?: Readonly<Record<string, unknown>> }): Promise<unknown>;
        };
        const wiredParams = boundParams.length > 0 ? wireParams({ params: boundParams }) : undefined;
        const extractRows = (raw: unknown): Record<string, unknown>[] | undefined => {
          if (Array.isArray(raw)) {
            return raw.map((r) => normalizeRow(r as Readonly<Record<string, unknown>>));
          }
          if (isTableLike(raw)) return rowsFromTable(raw);
          if (raw && typeof raw === "object" && typeof (raw as { bytes?: unknown }).bytes === "function") {
            const text = new TextDecoder().decode((raw as { bytes(): Uint8Array }).bytes()).trim();
            if (!text) return [];
            return text.split(/\r?\n/).filter(Boolean).map((line) => normalizeRow(JSON.parse(line) as Readonly<Record<string, unknown>>));
          }
          if (typeof raw === "string") {
            const text = raw.trim();
            if (!text) return [];
            if (text.startsWith("[")) {
              const arr = JSON.parse(text) as unknown[];
              return arr.map((r) => normalizeRow(r as Readonly<Record<string, unknown>>));
            }
            return text.split(/\r?\n/).filter(Boolean).map((line) => normalizeRow(JSON.parse(line) as Readonly<Record<string, unknown>>));
          }
          return undefined;
        };
        if (wiredParams && typeof connAny.queryBindAsync === "function") {
          const raw = await connAny.queryBindAsync(sql, wiredParams, { format: "JSONEachRow" });
          const parsedRows = extractRows(raw);
          if (parsedRows) return { rows: parsedRows, sourceSql: sql, usedRemote: true };
        }
        if (typeof connAny.raw === "function") {
          const raw = wiredParams ? await connAny.raw(sql, { params: wiredParams }) : await connAny.raw(sql);
          const parsedRows = extractRows(raw);
          if (parsedRows) return { rows: parsedRows, sourceSql: sql, usedRemote: true };
        }
        if (typeof connAny.queryAsync === "function") {
          const raw = await connAny.queryAsync(
            sql,
            wiredParams ? { format: "JSONEachRow", params: wiredParams } : { format: "JSONEachRow" },
          );
          const parsedRows = extractRows(raw);
          if (parsedRows) return { rows: parsedRows, sourceSql: sql, usedRemote: true };
        }
        fail("E-CAPABILITY", "Provided connection does not support read-only pre-aggregation queries.");
      }
      fail("E-TYPE", "createHybridPreaggConnector() expects a Connection, SealedClient, LocalFrame, Table, or row array.");
    };

    let inflightHydrate: Promise<HybridPreaggCubeMeta> | undefined;
    let hydrateGen = 0;

    const hydrate = async (force = false): Promise<HybridPreaggCubeMeta> => {
      if (cachedMeta && cachedRows && !force) return cachedMeta;
      if (inflightHydrate && !force) return inflightHydrate;
      const gen = ++hydrateGen;
      const p = (async (): Promise<HybridPreaggCubeMeta> => {
        const loaded = await loadRowsFromSource();
        if (loaded.usedRemote) remoteQueries++;
        const meta: HybridPreaggCubeMeta = Object.freeze({
          numRows: loaded.rows.length,
          dimensions: dimNames,
          measures: measureMeta,
          ...(timeColumn ? { timeColumn } : {}),
          hydratedAt: new Date().toISOString(),
          ...(loaded.sourceSql ? { sourceSql: loaded.sourceSql } : {}),
          queryCount: remoteQueries,
        });
        if (gen === hydrateGen) {
          cachedRows = loaded.rows;
          cachedLocal = cachedRows.length > 0 ? (toLocal(cachedRows) as LocalFrame<any>) : undefined;
          cachedMeta = meta;
        }
        return meta;
      })();
      inflightHydrate = p;
      try {
        return await p;
      } finally {
        if (inflightHydrate === p) inflightHydrate = undefined;
      }
    };

    return Object.freeze({
      measureMeta,
      localFrame: () => cachedLocal,
      hydrate: () => hydrate(false),
      refresh: () => hydrate(true),
      cube: () => cachedMeta,
      stats: (): HybridPreaggStats =>
        Object.freeze({
          remoteQueries,
          localQueries,
          lastLocalMs,
          cubeRows: cachedRows?.length ?? 0,
          hydrated: cachedRows !== undefined,
        }),
      reset: (): void => {
        hydrateGen++;
        inflightHydrate = undefined;
        cachedRows = undefined;
        cachedLocal = undefined;
        cachedMeta = undefined;
      },
      async query(q: MosaicQuery): Promise<unknown> {
        if (!isPlainRecord(q)) fail("E-TYPE", "Mosaic connector query() expects a query object.");
        if (q.type === "exec" && typeof q.sql === "string" && MUTATING_SQL_RE.test(q.sql)) {
          fail("E-LAW", "Mosaic connector is strictly read-only and rejects DDL/DML statements (L8).");
        }
        await hydrate(false);
        if (!cachedRows) await hydrate(false);
        const start = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
        const { result } = executeLocalCubeQuery(cachedRows!, measureMeta, timeColumn, q, defaultArrowFormat);
        const end = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
        localQueries++;
        lastLocalMs = Math.max(0, end - start);
        return result;
      },
    });
  },
);

// ---- Pure URL State Serialization (L8, L10, L11; ADR 0249) ----

const CHDF_URL_TAG = "$chdf";

function encodeUrlValue(val: unknown, depth = 0): unknown {
  if (depth > 32) fail("E-TYPE", "URL state JSON exceeds maximum nesting depth.");
  if (val === null || typeof val === "boolean" || typeof val === "string") return val;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) fail("E-TYPE", `URL state cannot contain non-finite number ${String(val)}.`);
    return val;
  }
  if (typeof val === "bigint") {
    return { [CHDF_URL_TAG]: "bigint", v: val.toString() };
  }
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) fail("E-TYPE", "URL state cannot contain invalid Date.");
    return { [CHDF_URL_TAG]: "date", v: val.toISOString() };
  }
  if (isDecimalValue(val)) {
    return { [CHDF_URL_TAG]: "decimal", u: val.unscaled.toString(), s: val.scale };
  }
  if (isInstantValue(val)) {
    return {
      [CHDF_URL_TAG]: "instant",
      t: val.ticks.toString(),
      p: val.precision,
      ...(val.tz !== undefined ? { tz: val.tz } : {}),
    };
  }
  if (isDateValue(val)) {
    return { [CHDF_URL_TAG]: "dateval", d: val.days };
  }
  if (Array.isArray(val)) {
    if (val.length > 512) fail("E-BUDGET", "URL state array exceeds maximum length.");
    return val.map((el) => encodeUrlValue(el, depth + 1));
  }
  if (isPlainRecord(val)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val)) {
      if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `URL state rejects forbidden key ${JSON.stringify(k)}.`);
      const entry = val[k];
      if (entry !== undefined) out[k] = encodeUrlValue(entry, depth + 1);
    }
    return out;
  }
  fail("E-TYPE", "URL state contains unsupported non-JSON value.");
}

function decodeUrlValue(val: unknown, depth = 0): unknown {
  if (depth > 32) fail("E-TYPE", "URL state JSON exceeds maximum nesting depth.");
  if (val === null || typeof val === "boolean" || typeof val === "string") return val;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) fail("E-TYPE", `URL state cannot contain non-finite number ${String(val)}.`);
    return val;
  }
  if (Array.isArray(val)) {
    if (val.length > 512) fail("E-BUDGET", "URL state array exceeds maximum length.");
    return val.map((el) => decodeUrlValue(el, depth + 1));
  }
  if (isPlainRecord(val)) {
    for (const k of Object.keys(val)) {
      if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `URL state rejects forbidden key ${JSON.stringify(k)}.`);
    }
    if (typeof val[CHDF_URL_TAG] === "string") {
      const tag = val[CHDF_URL_TAG];
      const keys = Object.keys(val);
      if (tag === "bigint" && keys.length === 2 && typeof val["v"] === "string" && /^-?\d+$/.test(val["v"])) {
        return BigInt(val["v"]);
      }
      if (tag === "date" && keys.length === 2 && typeof val["v"] === "string") {
        const d = new Date(val["v"]);
        if (Number.isNaN(d.getTime())) fail("E-TYPE", `Invalid encoded Date ${JSON.stringify(val["v"])} in URL state.`);
        return d;
      }
      if (
        tag === "decimal" &&
        keys.length === 3 &&
        typeof val["u"] === "string" &&
        /^-?\d+$/.test(val["u"]) &&
        typeof val["s"] === "number" &&
        Number.isSafeInteger(val["s"]) &&
        val["s"] >= 0 &&
        val["s"] <= 76
      ) {
        return new DecimalValueImpl(BigInt(val["u"]), val["s"]);
      }
      if (
        tag === "instant" &&
        (keys.length === 3 || keys.length === 4) &&
        typeof val["t"] === "string" &&
        /^-?\d+$/.test(val["t"]) &&
        typeof val["p"] === "number" &&
        Number.isSafeInteger(val["p"]) &&
        val["p"] >= 0 &&
        val["p"] <= 9
      ) {
        const tz = val["tz"];
        if (tz !== undefined && typeof tz !== "string") fail("E-TYPE", "Invalid instant tz in URL state.");
        if (keys.length === 4 && tz === undefined) fail("E-IR", "Malformed instant tagged value in URL state.");
        return new InstantValueImpl(BigInt(val["t"]), val["p"] as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9, tz);
      }
      if (tag === "dateval" && keys.length === 2 && typeof val["d"] === "number" && Number.isSafeInteger(val["d"])) {
        return new DateValueImpl(val["d"]);
      }
      fail("E-IR", `Malformed tagged value ${JSON.stringify(tag)} in URL state.`);
    }
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val)) {
      out[k] = decodeUrlValue(val[k], depth + 1);
    }
    return out;
  }
  fail("E-TYPE", "URL state contains unsupported non-JSON value.");
}

function assertSafeJsonValue(val: unknown, depth = 0): void {
  if (depth > 32) fail("E-TYPE", "URL state JSON exceeds maximum nesting depth.");
  if (val === null || typeof val === "boolean" || typeof val === "string" || typeof val === "bigint") return;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) fail("E-TYPE", "URL state cannot contain invalid Date.");
    return;
  }
  if (isDecimalValue(val) || isInstantValue(val) || isDateValue(val)) return;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) fail("E-TYPE", `URL state cannot contain non-finite number ${String(val)}.`);
    return;
  }
  if (Array.isArray(val)) {
    if (val.length > 512) fail("E-BUDGET", "URL state array exceeds maximum length.");
    for (const el of val) assertSafeJsonValue(el, depth + 1);
    return;
  }
  if (isPlainRecord(val)) {
    for (const k of Object.keys(val)) {
      if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `URL state rejects forbidden key ${JSON.stringify(k)}.`);
      assertSafeJsonValue(val[k], depth + 1);
    }
    return;
  }
  fail("E-TYPE", "URL state contains unsupported non-JSON value.");
}

function validateWhereExprShape(expr: unknown, depth = 0): WhereExpr {
  if (depth > MAX_WHERE_DEPTH) fail("E-BUDGET", "URL filter nesting depth exceeds maximum.");
  if (!isPlainRecord(expr)) fail("E-IR", "URL filter node must be a plain object.");
  for (const k of Object.keys(expr)) {
    if (FORBIDDEN_KEYS.has(k)) fail("E-IR", `Forbidden key ${JSON.stringify(k)} in URL filter.`);
  }
  if ("and" in expr) {
    if (!Array.isArray(expr["and"])) fail("E-IR", "URL filter `and` must be an array.");
    return { and: expr["and"].map((s) => validateWhereExprShape(s, depth + 1)) };
  }
  if ("or" in expr) {
    if (!Array.isArray(expr["or"])) fail("E-IR", "URL filter `or` must be an array.");
    return { or: expr["or"].map((s) => validateWhereExprShape(s, depth + 1)) };
  }
  if ("not" in expr) {
    return { not: validateWhereExprShape(expr["not"], depth + 1) };
  }
  const col = assertSafeIdent(expr["col"], "URL filter column");
  const op = expr["op"];
  if (typeof op !== "string" || !ALLOWED_WHERE_OPS.has(op as WhereOp)) {
    fail("E-IR", `Unsupported URL filter op ${JSON.stringify(op)}.`);
  }
  if (op === "isNull" || op === "notNull") return { col, op };
  if (op === "in" || op === "notIn") {
    if (!Array.isArray(expr["values"])) fail("E-IR", `URL filter op ${op} requires values array.`);
    assertSafeJsonValue(expr["values"]);
    return { col, op, values: expr["values"] as readonly unknown[] };
  }
  if (op === "between") {
    assertSafeJsonValue(expr["low"]);
    assertSafeJsonValue(expr["high"]);
    return { col, op, low: expr["low"], high: expr["high"] };
  }
  assertSafeJsonValue(expr["value"]);
  if (op === "matches") {
    if (typeof expr["value"] !== "string") fail("E-IR", "URL filter op matches requires a string pattern.");
    compileSafeRegex(expr["value"]);
  } else if ((op === "like" || op === "ilike") && typeof expr["value"] === "string" && expr["value"].length > 256) {
    fail("E-BUDGET", "LIKE pattern exceeds maximum length (256).");
  }
  return { col, op: op as WhereOp, value: expr["value"] };
}

function parseTimestampNs(val: unknown): bigint | undefined {
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isNaN(ms) ? undefined : BigInt(ms) * 1_000_000n;
  }
  if (isInstantValue(val)) {
    return val.ticks * (10n ** BigInt(9 - val.precision));
  }
  if (isDateValue(val)) {
    return BigInt(val.days) * 86_400_000_000_000n;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
      ? `${trimmed}T00:00:00.000Z`
      : /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)
        ? `${trimmed.replace(" ", "T")}Z`
        : trimmed;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? undefined : BigInt(ms) * 1_000_000n;
  }
  return undefined;
}

function extractStructuralWhereTimeSpan(where: readonly WhereExpr[] | undefined, timeCol?: string): bigint | undefined {
  if (!where?.length) return undefined;
  const flat: WhereClause[] = [];
  const collectTopAnd = (e: WhereExpr): void => {
    if ("and" in e) {
      for (const s of e.and) collectTopAnd(s);
    } else if (!("or" in e) && !("not" in e)) {
      flat.push(e);
    }
  };
  for (const w of where) collectTopAnd(w);
  const byCol = new Map<string, { low?: bigint; high?: bigint }>();
  for (const c of flat) {
    if (timeCol !== undefined && c.col !== timeCol) continue;
    if (c.op === "between") {
      const lo = parseTimestampNs(c.low);
      const hi = parseTimestampNs(c.high);
      if (lo !== undefined && hi !== undefined) {
        const cur = byCol.get(c.col) ?? {};
        if (cur.low === undefined || lo > cur.low) cur.low = lo;
        if (cur.high === undefined || hi < cur.high) cur.high = hi;
        byCol.set(c.col, cur);
      }
    } else if (c.op === "gt" || c.op === "gte") {
      const lo = parseTimestampNs(c.value);
      if (lo !== undefined) {
        const cur = byCol.get(c.col) ?? {};
        if (cur.low === undefined || lo > cur.low) cur.low = lo;
        byCol.set(c.col, cur);
      }
    } else if (c.op === "lt" || c.op === "lte") {
      const hi = parseTimestampNs(c.value);
      if (hi !== undefined) {
        const cur = byCol.get(c.col) ?? {};
        if (cur.high === undefined || hi < cur.high) cur.high = hi;
        byCol.set(c.col, cur);
      }
    }
  }
  let best: bigint | undefined;
  for (const { low, high } of byCol.values()) {
    if (low !== undefined && high !== undefined && high >= low) {
      const span = high - low;
      if (best === undefined || span < best) best = span;
    }
  }
  return best;
}

/**
 * Deterministically encode an `AnalyticalRequest` into `URLSearchParams` (pure L10, ADR 0249).
 */
export const requestToSearchParams: (req: AnalyticalRequest) => URLSearchParams = /* @__PURE__ */ takes(
  "requestToSearchParams",
  1,
  (req: AnalyticalRequest): URLSearchParams => {
    if (!isPlainRecord(req)) fail("E-TYPE", "requestToSearchParams() expects a plain AnalyticalRequest object.");
    for (const k of Object.keys(req)) {
      if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `requestToSearchParams() rejects forbidden key ${JSON.stringify(k)}.`);
    }
    const params = new URLSearchParams();
    params.set("from", assertSafeIdent(req.from, "AnalyticalRequest.from"));
    if (req.select?.length) params.set("select", req.select.map((c) => assertSafeIdent(c, "select")).join(","));
    if (req.by?.length) params.set("by", req.by.map((c) => assertSafeIdent(c, "by")).join(","));
    if (req.measures?.length) params.set("measures", req.measures.map((c) => assertSafeIdent(c, "measures")).join(","));
    if (req.rollup !== undefined) {
      params.set("rollup", Array.isArray(req.rollup) ? req.rollup.map((c) => assertSafeIdent(c, "rollup")).join(",") : String(req.rollup));
    }
    if (req.where !== undefined) {
      params.set("where", JSON.stringify(encodeUrlValue(req.where)));
    }
    if (req.having !== undefined) {
      params.set("having", JSON.stringify(encodeUrlValue(req.having)));
    }
    if (req.last !== undefined) params.set("last", String(req.last));
    if (req.timeRange !== undefined) {
      params.set("timeRange", JSON.stringify(encodeUrlValue(req.timeRange)));
    }
    if (req.every !== undefined) params.set("every", String(req.every));
    if (req.on !== undefined) params.set("on", assertSafeIdent(req.on, "on"));
    if (req.tz !== undefined) params.set("tz", String(req.tz));
    if (req.recordedAt !== undefined) {
      params.set("recordedAt", typeof req.recordedAt === "string" ? req.recordedAt : JSON.stringify(encodeUrlValue(req.recordedAt)));
    }
    if (req.orderBy !== undefined) {
      params.set("orderBy", JSON.stringify(encodeUrlValue(req.orderBy)));
    }
    if (req.limit !== undefined) {
      if (!Number.isSafeInteger(req.limit) || req.limit < 0) fail("E-TYPE", "AnalyticalRequest.limit must be a non-negative integer.");
      params.set("limit", String(req.limit));
    }
    if (req.offset !== undefined) {
      if (!Number.isSafeInteger(req.offset) || req.offset < 0) fail("E-TYPE", "AnalyticalRequest.offset must be a non-negative integer.");
      params.set("offset", String(req.offset));
    }
    if (req.cursor !== undefined) {
      params.set("cursor", typeof req.cursor === "string" ? req.cursor : JSON.stringify(encodeUrlValue(req.cursor)));
    }
    if (req.totals !== undefined) params.set("totals", String(Boolean(req.totals)));
    if (req.compare !== undefined) {
      params.set("compare", JSON.stringify(encodeUrlValue(req.compare)));
    }
    params.sort();
    return params;
  },
);

/**
 * Strictly parse `URLSearchParams` (or query string / record) into a validated `AnalyticalRequest`
 * (pure L10; delegates to `validateRequest(model, raw, policy)` when a `SemanticModel` is supplied; L8, L11; ADR 0249).
 */
export const searchParamsToRequest: {
  (params: URLSearchParams | string | Readonly<Record<string, string | readonly string[]>>, model: SemanticModel<any, any>, policy?: RequestPolicy): ValidatedAnalyticalRequest;
  (params: URLSearchParams | string | Readonly<Record<string, string | readonly string[]>>, model?: undefined, policy?: RequestPolicy): AnalyticalRequest;
} = /* @__PURE__ */ takes(
  "searchParamsToRequest",
  3,
  (
    input: URLSearchParams | string | Readonly<Record<string, string | readonly string[]>>,
    model?: SemanticModel<any, any>,
    policy?: RequestPolicy,
  ): AnalyticalRequest | ValidatedAnalyticalRequest => {
    let sp: URLSearchParams;
    if (input instanceof URLSearchParams) {
      sp = input;
    } else if (typeof input === "string") {
      if (input.length > MAX_URL_LENGTH) fail("E-BUDGET", `URL query string exceeds ${MAX_URL_LENGTH} bytes.`);
      sp = new URLSearchParams(input.startsWith("?") ? input.slice(1) : input);
    } else if (isPlainRecord(input)) {
      sp = new URLSearchParams();
      for (const [k, v] of Object.entries(input)) {
        if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `Forbidden URL param key ${JSON.stringify(k)}.`);
        if (Array.isArray(v)) {
          for (const item of v) sp.append(k, String(item));
        } else {
          sp.set(k, String(v));
        }
      }
    } else {
      fail("E-TYPE", "searchParamsToRequest() expects URLSearchParams, string, or plain record.");
    }

    if (sp.toString().length > MAX_URL_LENGTH) fail("E-BUDGET", `URL query string exceeds ${MAX_URL_LENGTH} bytes.`);
    for (const k of sp.keys()) {
      if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `Forbidden URL param key ${JSON.stringify(k)}.`);
    }

    const from = sp.get("from");
    if (!from) fail("E-TYPE", 'URL state is missing required "from" parameter.');
    const safeFrom = assertSafeIdent(from, "URL param `from`");

    const parseList = (key: string): readonly string[] | undefined => {
      const allVals = sp.getAll(key);
      if (!allVals.length) return undefined;
      const items = allVals.flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean);
      if (items.length > MAX_URL_LIST_ITEMS) fail("E-BUDGET", `URL param ${JSON.stringify(key)} exceeds ${MAX_URL_LIST_ITEMS} items.`);
      return items.map((s) => assertSafeIdent(s, `URL param ${key}`));
    };

    const parseJsonParam = (key: string): unknown => {
      const raw = sp.get(key);
      if (raw === null || raw === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        fail("E-IR", `Malformed JSON in URL param ${JSON.stringify(key)}.`);
      }
      return decodeUrlValue(parsed);
    };

    const parseNonNegInt = (key: string): number | undefined => {
      const raw = sp.get(key);
      if (raw === null || raw === "") return undefined;
      if (!/^\d+$/.test(raw)) fail("E-TYPE", `URL param ${JSON.stringify(key)} must be a non-negative integer.`);
      const n = Number(raw);
      if (!Number.isSafeInteger(n)) fail("E-TYPE", `URL param ${JSON.stringify(key)} exceeds safe integer bounds.`);
      return n;
    };

    const req: Record<string, unknown> = { from: safeFrom };
    const select = parseList("select");
    const by = parseList("by");
    const measures = parseList("measures");
    if (select) req["select"] = select;
    if (by) req["by"] = by;
    if (measures) req["measures"] = measures;

    const rollupRaw = sp.get("rollup");
    if (rollupRaw !== null && rollupRaw !== "") {
      if (rollupRaw === "true") req["rollup"] = true;
      else if (rollupRaw === "false") req["rollup"] = false;
      else req["rollup"] = parseList("rollup");
    }

    const whereRaw = parseJsonParam("where");
    if (whereRaw !== undefined) {
      if (Array.isArray(whereRaw)) {
        req["where"] = whereRaw.map((item) => validateWhereExprShape(item));
      } else if (isPlainRecord(whereRaw)) {
        const cleanMap: Record<string, unknown> = {};
        for (const [col, val] of Object.entries(whereRaw)) {
          cleanMap[assertSafeIdent(col, "URL where column")] = val;
        }
        req["where"] = cleanMap;
      } else {
        fail("E-IR", "URL param `where` must be a JSON array or equality map.");
      }
    }

    const havingRaw = parseJsonParam("having");
    if (havingRaw !== undefined) {
      if (!Array.isArray(havingRaw)) fail("E-IR", "URL param `having` must be a JSON array.");
      req["having"] = havingRaw.map((item) => validateWhereExprShape(item));
    }

    const last = sp.get("last");
    if (last !== null && last !== "") req["last"] = last;
    const timeRange = parseJsonParam("timeRange");
    if (timeRange !== undefined) req["timeRange"] = timeRange as TimeRange;
    const every = sp.get("every");
    if (every !== null && every !== "") req["every"] = every;
    const on = sp.get("on");
    if (on !== null && on !== "") req["on"] = assertSafeIdent(on, "URL param `on`");
    const tz = sp.get("tz");
    if (tz !== null && tz !== "") req["tz"] = tz;

    const recordedAtRaw = sp.get("recordedAt");
    if (recordedAtRaw !== null && recordedAtRaw !== "") {
      req["recordedAt"] = recordedAtRaw.startsWith("{") ? parseJsonParam("recordedAt") : recordedAtRaw;
    }

    const orderBy = parseJsonParam("orderBy");
    if (orderBy !== undefined) {
      if (!Array.isArray(orderBy)) fail("E-IR", "URL param `orderBy` must be a JSON array.");
      req["orderBy"] = orderBy.map((item) => {
        if (typeof item === "string") return assertSafeIdent(item, "URL orderBy");
        if (isPlainRecord(item)) {
          const dir = item["dir"];
          if (dir !== undefined && dir !== "asc" && dir !== "desc") fail("E-IR", "URL orderBy.dir must be asc or desc.");
          return {
            by: assertSafeIdent(item["by"], "URL orderBy.by"),
            ...(dir ? { dir } : {}),
            ...(item["nulls"] === "first" || item["nulls"] === "last" ? { nulls: item["nulls"] } : {}),
          };
        }
        fail("E-IR", "Invalid URL orderBy entry.");
      });
    }

    const limit = parseNonNegInt("limit");
    const offset = parseNonNegInt("offset");
    if (limit !== undefined) req["limit"] = limit;
    if (offset !== undefined) req["offset"] = offset;

    const cursorRaw = sp.get("cursor");
    if (cursorRaw !== null && cursorRaw !== "") {
      if (
        !cursorRaw.startsWith("{") &&
        !cursorRaw.startsWith("[") &&
        !cursorRaw.startsWith('"') &&
        cursorRaw !== "null" &&
        cursorRaw !== "true" &&
        cursorRaw !== "false" &&
        !/^-?\d+(?:\.\d+)?$/.test(cursorRaw) &&
        /^[A-Za-z0-9_-]+$/.test(cursorRaw)
      ) {
        req["cursor"] = cursorRaw;
      } else {
        const cursor = parseJsonParam("cursor");
        if (typeof cursor === "string" && cursor.length > 0) {
          req["cursor"] = cursor;
        } else if (isPlainRecord(cursor)) {
          req["cursor"] = cursor as Readonly<Record<string, BindValue>>;
        } else {
          fail("E-IR", "URL param `cursor` must be a base64url cursor token or JSON object.");
        }
      }
    }
    const totals = sp.get("totals");
    if (totals === "true" || totals === "false") req["totals"] = totals === "true";
    const compare = parseJsonParam("compare");
    if (compare !== undefined) {
      if (!isPlainRecord(compare) || typeof compare["shift"] !== "string") {
        fail("E-IR", "URL param `compare` must be a JSON object with `shift`.");
      }
      req["compare"] = compare;
    }

    if (model) {
      return validateRequest(model, req, policy);
    }

    // Structural policy enforcement when no SemanticModel is supplied (L11).
    if (policy) {
      const checkNonNegPolicyInt = (val: number | undefined, label: string): void => {
        if (val !== undefined && (!Number.isSafeInteger(val) || val < 0)) {
          fail("E-TYPE", `${label} must be a non-negative integer.`);
        }
      };
      checkNonNegPolicyInt(policy.maxLimit, "RequestPolicy.maxLimit");
      checkNonNegPolicyInt(policy.maxGroupBy, "RequestPolicy.maxGroupBy");
      checkNonNegPolicyInt(policy.maxHops, "RequestPolicy.maxHops");
      checkNonNegPolicyInt(policy.maxWhereClauses, "RequestPolicy.maxWhereClauses");

      if (policy.allowTables && !policy.allowTables.includes(safeFrom)) {
        fail("E-LAW", `Table ${JSON.stringify(safeFrom)} is not allowed by request policy (L11).`);
      }

      const checkRelationsAndHops = (colPath: string, ctxLabel: string): void => {
        if (!colPath.includes(".")) return;
        const parts = colPath.split(".");
        const hops = parts.slice(0, -1);
        if (policy.maxHops !== undefined && hops.length > policy.maxHops) {
          fail("E-BUDGET", `Relation path ${JSON.stringify(colPath)} in ${ctxLabel} has ${hops.length} hops, exceeding policy maxHops ${policy.maxHops} (L11).`);
        }
        if (policy.allowRelations) {
          for (let i = 1; i <= hops.length; i++) {
            const relPath = hops.slice(0, i).join(".");
            if (!policy.allowRelations.includes(relPath)) {
              fail("E-LAW", `Relation ${JSON.stringify(relPath)} in ${ctxLabel} is not allowed by request policy (L11).`);
            }
          }
        }
      };

      const checkDim = (col: string, role: "select" | "group" | "filter" | "none", ctxLabel: string): void => {
        checkRelationsAndHops(col, ctxLabel);
        if (role !== "none" && policy.allowDimensions && !policy.allowDimensions.includes(col)) {
          fail("E-LAW", `Dimension ${JSON.stringify(col)} in ${ctxLabel} is not allowed by request policy (L11).`);
        }
        if (role === "group" && policy.allowGroupDimensions && !policy.allowGroupDimensions.includes(col)) {
          fail("E-LAW", `Dimension ${JSON.stringify(col)} cannot be used for grouping under request policy (L11).`);
        }
        if (role === "filter" && policy.allowFilterDimensions && !policy.allowFilterDimensions.includes(col)) {
          fail("E-LAW", `Dimension ${JSON.stringify(col)} cannot be used for filtering under request policy (L11).`);
        }
      };

      if (policy.maxLimit !== undefined) {
        if (limit !== undefined && limit > policy.maxLimit) {
          fail("E-BUDGET", `Requested limit ${limit} exceeds policy maxLimit ${policy.maxLimit} (L11).`);
        }
        if (limit === undefined) req["limit"] = policy.maxLimit;
      }

      if (policy.maxGroupBy !== undefined && by && by.length > policy.maxGroupBy) {
        fail("E-BUDGET", `Requested ${by.length} group-by columns exceeds policy maxGroupBy ${policy.maxGroupBy} (L11).`);
      }

      if (select) {
        for (const sCol of select) checkDim(sCol, "select", "select");
      }
      if (by) {
        for (const dName of by) checkDim(dName, "group", "by");
      }
      if (Array.isArray(req["rollup"])) {
        for (const rCol of req["rollup"] as readonly string[]) checkDim(rCol, "group", "rollup");
      }
      if (measures) {
        for (const mName of measures) {
          checkRelationsAndHops(mName, "measures");
          if (policy.allowMeasures && !policy.allowMeasures.includes(mName)) {
            fail("E-LAW", `Measure ${JSON.stringify(mName)} is not allowed by request policy (L11).`);
          }
        }
      }
      if (typeof req["on"] === "string") {
        const onCol = req["on"];
        checkRelationsAndHops(onCol, "on");
        if (policy.allowDimensions && !policy.allowDimensions.includes(onCol)) {
          fail("E-LAW", `Dimension ${JSON.stringify(onCol)} in on is not allowed by request policy (L11).`);
        }
        if (req["every"] !== undefined && policy.allowGroupDimensions && !policy.allowGroupDimensions.includes(onCol)) {
          fail("E-LAW", `Dimension ${JSON.stringify(onCol)} cannot be used for grouping under request policy (L11).`);
        }
        if ((req["last"] !== undefined || req["timeRange"] !== undefined) && policy.allowFilterDimensions && !policy.allowFilterDimensions.includes(onCol)) {
          fail("E-LAW", `Dimension ${JSON.stringify(onCol)} cannot be used for filtering under request policy (L11).`);
        }
      }
      if (isPlainRecord(req["recordedAt"])) {
        for (const rk of Object.keys(req["recordedAt"])) {
          const hops = rk.split(".");
          if (policy.maxHops !== undefined && hops.length > policy.maxHops) {
            fail("E-BUDGET", `Relation path ${JSON.stringify(rk)} in recordedAt has ${hops.length} hops, exceeding policy maxHops ${policy.maxHops} (L11).`);
          }
          if (policy.allowRelations) {
            for (let i = 1; i <= hops.length; i++) {
              const relPath = hops.slice(0, i).join(".");
              if (!policy.allowRelations.includes(relPath)) {
                fail("E-LAW", `Relation ${JSON.stringify(relPath)} in recordedAt is not allowed by request policy (L11).`);
              }
            }
          }
        }
      }

      let clauseCount = 0;
      const walkExpr = (expr: WhereExpr, role: "filter" | "having"): void => {
        if ("and" in expr) { for (const s of expr.and) walkExpr(s, role); return; }
        if ("or" in expr) { for (const s of expr.or) walkExpr(s, role); return; }
        if ("not" in expr) { walkExpr(expr.not, role); return; }
        clauseCount++;
        if (role === "filter") {
          checkDim(expr.col, "filter", "where");
        } else {
          checkRelationsAndHops(expr.col, "having");
        }
      };

      const userWhereList: WhereExpr[] = [];
      if (Array.isArray(req["where"])) {
        for (const w of req["where"] as readonly WhereExpr[]) {
          walkExpr(w, "filter");
          userWhereList.push(w);
        }
      } else if (isPlainRecord(req["where"])) {
        for (const [col, value] of Object.entries(req["where"])) {
          clauseCount++;
          checkDim(col, "filter", "where");
          userWhereList.push({ col, op: "eq", value });
        }
      }
      if (Array.isArray(req["having"])) {
        for (const h of req["having"] as readonly WhereExpr[]) {
          walkExpr(h, "having");
        }
      }
      if (policy.maxWhereClauses !== undefined && clauseCount > policy.maxWhereClauses) {
        fail("E-BUDGET", `Request has ${clauseCount} where/having clauses, exceeding policy maxWhereClauses ${policy.maxWhereClauses} (L11).`);
      }

      // Enforce `requireTimeRange` & `maxWindow` across `last`, `timeRange`, and top-level `where` bounds.
      const maxWindowNs = policy.maxWindow !== undefined ? BigInt(fixedDuration(policy.maxWindow).ns) : undefined;
      if (policy.requireTimeRange || maxWindowNs !== undefined) {
        let boundedSpanNs: bigint | undefined;
        if (typeof req["last"] === "string" && req["last"]) {
          const lastNs = BigInt(fixedDuration(req["last"]).ns);
          if (boundedSpanNs === undefined || lastNs < boundedSpanNs) boundedSpanNs = lastNs;
        }
        if (req["timeRange"] !== undefined) {
          if (!isPlainRecord(req["timeRange"])) fail("E-IR", "URL param `timeRange` must be an object with `from` and `to`.");
          const fNs = parseTimestampNs(req["timeRange"]["from"]);
          const tNs = parseTimestampNs(req["timeRange"]["to"]);
          if (fNs !== undefined && tNs !== undefined) {
            if (tNs < fNs) fail("E-TYPE", "timeRange.to must be greater than or equal to timeRange.from.");
            const span = tNs - fNs;
            if (boundedSpanNs === undefined || span < boundedSpanNs) boundedSpanNs = span;
          }
        }
        const whereSpan = extractStructuralWhereTimeSpan(userWhereList, typeof req["on"] === "string" ? req["on"] : undefined);
        if (whereSpan !== undefined && (boundedSpanNs === undefined || whereSpan < boundedSpanNs)) {
          boundedSpanNs = whereSpan;
        }
        if (policy.requireTimeRange && boundedSpanNs === undefined) {
          fail("E-BUDGET", "Request policy requires a bounded time range (via last, timeRange, or bounded where predicates) (L11).");
        }
        if (maxWindowNs !== undefined && boundedSpanNs !== undefined && boundedSpanNs > maxWindowNs) {
          fail("E-BUDGET", `Requested time window exceeds policy maxWindow ${JSON.stringify(policy.maxWindow)} (L11).`);
        }
      }

      // Inject mandatory server-side RLS `requiredFilters` as top-level AND before user `where`.
      if (policy.requiredFilters !== undefined) {
        const injected: WhereExpr[] = [];
        if (Array.isArray(policy.requiredFilters)) {
          for (const rf of policy.requiredFilters) injected.push(validateWhereExprShape(rf));
        } else if (isPlainRecord(policy.requiredFilters)) {
          const map = policy.requiredFilters as Readonly<Record<string, readonly WhereExpr[]>>;
          const candidateKeys: string[] = [];
          if (Object.prototype.hasOwnProperty.call(map, "*")) candidateKeys.push("*");
          if (Object.prototype.hasOwnProperty.call(map, safeFrom)) candidateKeys.push(safeFrom);
          const dotIdx = safeFrom.indexOf(".");
          if (dotIdx !== -1) {
            const shortName = safeFrom.slice(dotIdx + 1);
            if (shortName !== safeFrom && Object.prototype.hasOwnProperty.call(map, shortName)) {
              candidateKeys.push(shortName);
            }
          }
          for (const k of candidateKeys) {
            const list = map[k];
            if (!Array.isArray(list)) fail("E-IR", `RequestPolicy.requiredFilters[${JSON.stringify(k)}] must be an array.`);
            for (const rf of list) injected.push(validateWhereExprShape(rf));
          }
        } else {
          fail("E-IR", "RequestPolicy.requiredFilters must be an array or per-table record.");
        }
        if (injected.length > 0) {
          req["where"] = [...injected, ...userWhereList];
        }
      }
    }

    return Object.freeze(req) as unknown as AnalyticalRequest;
  },
) as {
  (params: URLSearchParams | string | Readonly<Record<string, string | readonly string[]>>, model: SemanticModel<any, any>, policy?: RequestPolicy): ValidatedAnalyticalRequest;
  (params: URLSearchParams | string | Readonly<Record<string, string | readonly string[]>>, model?: undefined, policy?: RequestPolicy): AnalyticalRequest;
};

// ---- Zero-CDN Tufte-Slate Explore & Studio Web-Fetch Handler (ADR 0249) ----

export type ExploreTab = "explorer" | "metrics" | "code" | "ops";

export interface ExploreMigrationInfo {
  readonly statements: readonly string[];
  readonly blocked?: readonly { readonly target: string; readonly reason: string }[];
  readonly advisories?: readonly { readonly target: string; readonly reason: string }[];
  readonly summary?: string;
}

export interface ExploreOpsInfo {
  readonly tables?: readonly {
    readonly database: string;
    readonly table: string;
    readonly engine?: string;
    readonly columns: number;
    readonly sortingKey?: readonly string[];
  }[];
  readonly migrations?: ExploreMigrationInfo;
  readonly stats?: Readonly<Record<string, unknown>>;
}

export interface ExploreTableDataset {
  readonly name: string;
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly columns?: readonly { readonly name: string; readonly type?: string }[];
  readonly dimensions?: readonly string[];
  readonly measures?: readonly HybridPreaggMeasureSpec[];
  readonly timeColumn?: string;
  readonly sql?: string;
  readonly dsl?: string;
  readonly sealSnippet?: string;
}

export type ExploreSource =
  | HybridPreaggConnector
  | Connection<any>
  | SealedClient<any>
  | LocalFrame<any>
  | Table<any>
  | readonly Readonly<Record<string, unknown>>[]
  | {
      readonly connector?: HybridPreaggConnector;
      readonly tables?: readonly ExploreTableDataset[];
      readonly model?: SemanticModel<any, any>;
      readonly catalog?: CatalogSnapshot;
      readonly ops?: ExploreOpsInfo;
      readonly sealedClient?: SealedClient<any>;
      readonly queries?: Readonly<Record<string, string>>;
    };

export interface ExploreHandlerOptions {
  readonly title?: string;
  readonly initialTab?: ExploreTab;
  readonly basePath?: string;
  readonly table?: string;
  readonly dimensions?: readonly string[];
  readonly measures?: readonly HybridPreaggMeasureSpec[];
  readonly timeColumn?: string;
  readonly policy?: RequestPolicy;
  readonly ops?: ExploreOpsInfo;
  readonly catalog?: CatalogSnapshot;
  readonly cors?: boolean;
  readonly maxRows?: number;
  readonly dslSnippet?: string;
  readonly sqlSnippet?: string;
  readonly sealSnippet?: string;
}

function escHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function renderSparklineSvg(values: readonly number[], width = 140, height = 34): string {
  if (!values.length) {
    return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true"><line x1="2" y1="${height - 4}" x2="${width - 2}" y2="${height - 4}" stroke="#cbd5e1" stroke-width="1" stroke-dasharray="2 2"/></svg>`;
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pad = 4;
  const pts = values.map((v, i) => {
    const x = values.length === 1 ? width / 2 : pad + (i / (values.length - 1)) * (width - pad * 2);
    const y = height - pad - ((v - min) / span) * (height - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const lastPt = pts[pts.length - 1]!.split(",");
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="sparkline"><polyline fill="none" stroke="#334155" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(" ")}"/><circle cx="${lastPt[0]}" cy="${lastPt[1]}" r="2.2" fill="#0f172a"/></svg>`;
}

function inferColumns(rows: readonly Readonly<Record<string, unknown>>[]): readonly { readonly name: string; readonly type: string }[] {
  const first = rows[0];
  if (!first) return [];
  return Object.keys(first).map((name) => {
    const sample = first[name];
    const type =
      typeof sample === "number"
        ? Number.isInteger(sample) ? "Int64" : "Float64"
        : typeof sample === "boolean"
          ? "Bool"
          : "String";
    return { name, type };
  });
}

function inferDimensionsAndMeasures(
  rows: readonly Readonly<Record<string, unknown>>[],
  explicitDims?: readonly string[],
  explicitMeasures?: readonly HybridPreaggMeasureSpec[],
): { readonly dimensions: readonly string[]; readonly measures: readonly HybridPreaggMeasureSpec[] } {
  if (explicitDims && explicitMeasures) {
    return { dimensions: explicitDims, measures: explicitMeasures };
  }
  const cols = inferColumns(rows);
  const dims: string[] = explicitDims ? [...explicitDims] : [];
  const measures: HybridPreaggMeasureSpec[] = explicitMeasures ? [...explicitMeasures] : [];
  for (const c of cols) {
    if (c.name.startsWith("_chdf_")) continue;
    if (!explicitDims && c.type === "String") dims.push(c.name);
    else if (!explicitMeasures && (c.type === "Int64" || c.type === "Float64")) {
      measures.push({ name: c.name, column: c.name, kind: "additive" });
    }
  }
  return { dimensions: dims, measures };
}

function computeKpis(
  rows: readonly Readonly<Record<string, unknown>>[],
  measures: readonly HybridPreaggMeasureSpec[],
  timeColumn: string | undefined,
): readonly {
  readonly name: string;
  readonly kind: HybridMeasureKind;
  readonly value: number | null;
  readonly label: string;
  readonly warning?: string;
  readonly series: readonly number[];
  readonly sparklineSvg: string;
}[] {
  return measures.map((m) => {
    let value: number | null = null;
    let label = "sum";
    let warning: string | undefined;
    try {
      if (m.kind === "additive") {
        label = "sum";
        value = aggregateGroup(rows, m, "sum", m.column ?? m.name, timeColumn);
      } else if (m.kind === "ratio") {
        label = "ratio (num/den)";
        value = aggregateGroup(rows, m, "ratio", m.column ?? m.name, timeColumn);
      } else if (m.kind === "snapshot") {
        label = "last (non-summable)";
        value = aggregateGroup(rows, m, "last", m.column ?? m.name, timeColumn);
      } else {
        label = "max (non-additive)";
        value = aggregateGroup(rows, m, "max", m.column ?? m.name, timeColumn);
      }
    } catch (err) {
      warning = err instanceof Error ? err.message : String(err);
      value = null;
    }
    const seriesSource = timeColumn
      ? [...rows].sort((a, b) => compareScalar(a[timeColumn], b[timeColumn]))
      : rows;
    const series: number[] = [];
    for (const r of seriesSource.slice(-24)) {
      if (m.kind === "ratio" && m.numerator && m.denominator) {
        const nv = toFiniteNumber(r[m.numerator]);
        const dv = toFiniteNumber(r[m.denominator]);
        if (nv !== null && dv !== null && dv !== 0) series.push((nv / dv) * (m.scale ?? 1));
      } else {
        const v = toFiniteNumber(r[m.column ?? m.name]);
        if (v !== null) series.push(v);
      }
    }
    return {
      name: m.name,
      kind: m.kind,
      value,
      label,
      ...(warning ? { warning } : {}),
      series,
      sparklineSvg: renderSparklineSvg(series),
    };
  });
}

function buildExploreHtml(meta: {
  readonly title: string;
  readonly initialTab: ExploreTab;
  readonly basePath: string;
  readonly tables: readonly { readonly name: string; readonly columns: readonly { readonly name: string; readonly type?: string }[]; readonly dimensions: readonly string[]; readonly measures: readonly HybridPreaggMeasureSpec[]; readonly timeColumn?: string }[];
  readonly kpis: readonly { readonly name: string; readonly kind: HybridMeasureKind; readonly value: number | null; readonly label: string; readonly warning?: string; readonly sparklineSvg: string }[];
  readonly dslSnippet: string;
  readonly sqlSnippet: string;
  readonly sealSnippet: string;
  readonly ops: ExploreOpsInfo;
}): { readonly html: string; readonly csp: string } {
  const inlineScript = `
(function(){
  const INIT = ${safeJsonForScript(meta)};
  const base = INIT.basePath === "/" ? "" : INIT.basePath;
  const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
  const emptyFilters = () => Object.create(null);
  let fetchSeq = 0;
  let activeController = null;
  let state = {
    tab: INIT.initialTab || "explorer",
    table: (INIT.tables[0] && INIT.tables[0].name) || "",
    filters: emptyFilters(),
    sortBy: "",
    sortDir: "asc",
    search: "",
    limit: 50,
    offset: 0
  };
  const esc = (s) => String(s == null ? "" : s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
  function readUrl(){
    const sp = new URLSearchParams(location.search);
    if(sp.get("from")) state.table = sp.get("from");
    if(sp.get("tab")) state.tab = sp.get("tab");
    if(sp.get("q")) state.search = sp.get("q");
    if(sp.get("where")){
      try {
        const w = JSON.parse(sp.get("where"));
        if(Array.isArray(w)){
          state.filters = emptyFilters();
          w.forEach(c => {
            if(c && typeof c.col === "string" && !FORBIDDEN.has(c.col) && c.op === "eq") state.filters[c.col] = c.value;
          });
        }
      } catch {}
    }
  }
  function syncUrl(){
    const sp = new URLSearchParams();
    if(state.table) sp.set("from", state.table);
    if(state.tab !== "explorer") sp.set("tab", state.tab);
    if(state.search) sp.set("q", state.search);
    const clauses = Object.entries(state.filters).filter(([col]) => !FORBIDDEN.has(col)).map(([col,value]) => ({ col, op: "eq", value }));
    if(clauses.length) sp.set("where", JSON.stringify(clauses));
    sp.set("limit", String(state.limit));
    history.replaceState(null, "", location.pathname + "?" + sp.toString());
  }
  function showTab(tab){
    state.tab = tab;
    document.querySelectorAll("[data-tab-btn]").forEach(el => {
      const active = el.getAttribute("data-tab-btn") === tab;
      el.setAttribute("aria-selected", active ? "true" : "false");
      el.classList.toggle("active", active);
    });
    document.querySelectorAll("[data-tab-panel]").forEach(el => {
      el.hidden = el.getAttribute("data-tab-panel") !== tab;
    });
    syncUrl();
  }
  async function loadData(){
    const seq = ++fetchSeq;
    if(activeController){
      try { activeController.abort(); } catch {}
    }
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    activeController = ctrl;
    const fetchOpts = ctrl ? { signal: ctrl.signal } : undefined;
    const filterSp = new URLSearchParams();
    if(state.table) filterSp.set("from", state.table);
    const clauses = Object.entries(state.filters).filter(([col]) => !FORBIDDEN.has(col)).map(([col,value]) => ({ col, op: "eq", value }));
    if(clauses.length) filterSp.set("where", JSON.stringify(clauses));
    if(state.search) filterSp.set("q", state.search);
    const pageSp = new URLSearchParams(filterSp);
    if(state.sortBy) pageSp.set("orderBy", JSON.stringify([{ by: state.sortBy, dir: state.sortDir }]));
    pageSp.set("limit", String(state.limit));
    pageSp.set("offset", String(state.offset));
    syncUrl();
    try {
      const [qRes, fRes, kRes] = await Promise.all([
        fetch(base + "/api/query?" + pageSp.toString(), fetchOpts),
        fetch(base + "/api/facets?" + filterSp.toString(), fetchOpts),
        fetch(base + "/api/kpis?" + filterSp.toString(), fetchOpts)
      ]);
      const [qData, fData, kData] = await Promise.all([qRes.json(), fRes.json(), kRes.json()]);
      if(seq !== fetchSeq) return;
      renderTable(qData);
      renderFacets(fData);
      renderKpis(kData);
    } catch (err) {
      if((err && err.name === "AbortError") || seq !== fetchSeq) return;
      throw err;
    } finally {
      if(activeController === ctrl) activeController = null;
    }
  }
  function renderFacets(data){
    const el = document.getElementById("facets");
    if(!el) return;
    if(!data || !data.facets || !Object.keys(data.facets).length){ el.innerHTML = '<div class="muted">No dimension facets available.</div>'; return; }
    let html = "";
    for(const [dim, vals] of Object.entries(data.facets)){
      if(FORBIDDEN.has(dim)) continue;
      html += '<div class="facet-group"><div class="facet-title">' + esc(dim) + '</div>';
      for(const item of vals){
        const active = String(state.filters[dim] ?? "") === String(item.value);
        html += '<button class="facet-chip' + (active ? " active" : "") + '" data-dim="' + esc(dim) + '" data-val="' + esc(item.value) + '">' + esc(item.value) + ' <span class="num">' + esc(item.count) + '</span></button>';
      }
      html += '</div>';
    }
    el.innerHTML = html;
    el.querySelectorAll(".facet-chip").forEach(btn => {
      btn.addEventListener("click", () => {
        const d = btn.getAttribute("data-dim");
        const v = btn.getAttribute("data-val");
        if(!d || FORBIDDEN.has(d)) return;
        if(String(state.filters[d] ?? "") === v) delete state.filters[d];
        else state.filters[d] = v;
        state.offset = 0;
        loadData();
      });
    });
  }
  function renderTable(data){
    const wrap = document.getElementById("table-wrap");
    const countEl = document.getElementById("row-count");
    if(!wrap) return;
    if(!data || !data.ok){ wrap.innerHTML = '<div class="err">' + esc((data && data.message) || "Query failed") + '</div>'; return; }
    const rows = data.rows || [];
    if(countEl) countEl.textContent = rows.length + " row(s) shown" + (data.total != null ? " of " + data.total : "");
    if(!rows.length){ wrap.innerHTML = '<div class="muted">No matching rows.</div>'; return; }
    const cols = Object.keys(rows[0]);
    let html = '<table class="grid"><thead><tr>';
    for(const c of cols){
      const arrow = state.sortBy === c ? (state.sortDir === "asc" ? " ▲" : " ▼") : "";
      html += '<th data-col="' + esc(c) + '">' + esc(c) + arrow + '</th>';
    }
    html += '</tr></thead><tbody>';
    for(const r of rows){
      html += '<tr>';
      for(const c of cols){
        const v = r[c];
        const cls = typeof v === "number" ? ' class="num"' : "";
        html += '<td' + cls + '>' + esc(v == null ? "∅" : (typeof v === "object" ? JSON.stringify(v) : v)) + '</td>';
      }
      html += '</tr>';
    }
    html += '</tbody></table>';
    wrap.innerHTML = html;
    wrap.querySelectorAll("th[data-col]").forEach(th => {
      th.addEventListener("click", () => {
        const col = th.getAttribute("data-col");
        if(state.sortBy === col) state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
        else { state.sortBy = col; state.sortDir = "asc"; }
        loadData();
      });
    });
  }
  function renderKpis(data){
    const el = document.getElementById("kpi-grid");
    if(!el || !data || !data.kpis) return;
    el.innerHTML = data.kpis.map(k =>
      '<article class="kpi-card"><div class="kpi-head"><span class="kpi-name">' + esc(k.name) +
      '</span><span class="badge badge-' + esc(k.kind) + '">' + esc(k.kind) + '</span></div>' +
      '<div class="kpi-value num">' + esc(k.value == null ? "—" : Number(k.value).toLocaleString(undefined, { maximumFractionDigits: 4 })) + '</div>' +
      '<div class="kpi-sub">' + esc(k.label) + (k.warning ? ' · <span class="err">' + esc(k.warning) + '</span>' : '') + '</div>' +
      '<div class="kpi-spark">' + (k.sparklineSvg || "") + '</div></article>'
    ).join("");
  }
  document.addEventListener("DOMContentLoaded", () => {
    readUrl();
    document.querySelectorAll("[data-tab-btn]").forEach(btn => {
      btn.addEventListener("click", () => showTab(btn.getAttribute("data-tab-btn")));
    });
    const tblSel = document.getElementById("table-select");
    if(tblSel){
      tblSel.value = state.table;
      tblSel.addEventListener("change", () => { state.table = tblSel.value; state.filters = emptyFilters(); state.offset = 0; loadData(); });
    }
    const searchEl = document.getElementById("search-input");
    if(searchEl){
      searchEl.value = state.search;
      searchEl.addEventListener("input", () => { state.search = searchEl.value; state.offset = 0; loadData(); });
    }
    const clearBtn = document.getElementById("clear-filters");
    if(clearBtn) clearBtn.addEventListener("click", () => { state.filters = emptyFilters(); state.search = ""; if(searchEl) searchEl.value = ""; state.offset = 0; loadData(); });
    showTab(state.tab);
    loadData();
  });
})();
`.trim();

  const scriptHashB64 = encodeBase64Bytes(sha256Bytes(inlineScript));
  const csp = `default-src 'none'; script-src 'sha256-${scriptHashB64}'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

  const tableOptionsHtml = meta.tables
    .map((t) => `<option value="${escHtml(t.name)}">${escHtml(t.name)}</option>`)
    .join("");
  const kpiCardsHtml = meta.kpis
    .map(
      (k) => `<article class="kpi-card"><div class="kpi-head"><span class="kpi-name">${escHtml(k.name)}</span><span class="badge badge-${escHtml(k.kind)}">${escHtml(k.kind)}</span></div><div class="kpi-value num">${escHtml(k.value === null ? "—" : k.value.toLocaleString(undefined, { maximumFractionDigits: 4 }))}</div><div class="kpi-sub">${escHtml(k.label)}${k.warning ? ` · <span class="err">${escHtml(k.warning)}</span>` : ""}</div><div class="kpi-spark">${k.sparklineSvg}</div></article>`,
    )
    .join("");

  const opsTablesHtml = (meta.ops.tables ?? [])
    .map(
      (t) => `<tr><td>${escHtml(t.database)}.${escHtml(t.table)}</td><td>${escHtml(t.engine ?? "—")}</td><td class="num">${escHtml(t.columns)}</td><td>${escHtml((t.sortingKey ?? []).join(", ") || "—")}</td></tr>`,
    )
    .join("");

  const migrationStmts = meta.ops.migrations?.statements ?? [];
  const migrationsHtml = migrationStmts.length
    ? `<pre class="code-box">${escHtml(migrationStmts.join(";\n\n") + ";")}</pre>`
    : `<p class="muted">No pending migration statements supplied. Pass <code>--ddl</code> or an ops snapshot to inspect migrations.</p>`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(meta.title)}</title>
<style>
:root{--bg:#fafaf8;--surface:#fff;--fg:#1f2328;--muted:#57606a;--line:#d8dee4;--accent:#334155;--chip:#f1f5f9;--err:#b91c1c;--ok:#0f766e}
@media(prefers-color-scheme:dark){:root{--bg:#0f1419;--surface:#161b22;--fg:#e6edf3;--muted:#8b949e;--line:#30363d;--accent:#94a3b8;--chip:#21262d;--err:#f87171;--ok:#2dd4bf}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 Georgia,Cambria,"Times New Roman",serif}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 24px;border-bottom:1px solid var(--line);background:var(--surface)}
h1{margin:0;font-size:18px;font-weight:600;letter-spacing:-0.01em}
.subtitle{font:12px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}
nav[role="tablist"]{display:flex;gap:4px;padding:0 24px;border-bottom:1px solid var(--line);background:var(--surface)}
nav button{border:0;background:transparent;color:var(--muted);padding:10px 14px;cursor:pointer;font:13px/1.2 ui-sans-serif,system-ui,sans-serif;border-bottom:2px solid transparent}
nav button.active{color:var(--fg);border-bottom-color:var(--accent);font-weight:600}
main{max-width:1320px;margin:0 auto;padding:20px 24px}
.toolbar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:14px;font-family:ui-sans-serif,system-ui,sans-serif}
select,input,button.btn{padding:6px 10px;border:1px solid var(--line);border-radius:4px;background:var(--surface);color:var(--fg);font:13px/1.2 ui-sans-serif,system-ui,sans-serif}
button.btn{cursor:pointer}
.explorer-grid{display:grid;grid-template-columns:230px minmax(0,1fr);gap:18px}
@media(max-width:860px){.explorer-grid{grid-template-columns:1fr}}
.facet-group{margin-bottom:14px;border-top:1px solid var(--line);padding-top:8px}
.facet-title{font:600 11px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;text-transform:uppercase;color:var(--muted);margin-bottom:6px}
.facet-chip{display:inline-flex;align-items:center;gap:6px;margin:0 5px 5px 0;padding:3px 8px;border:1px solid var(--line);border-radius:3px;background:var(--chip);color:var(--fg);font:12px/1.3 ui-sans-serif,system-ui,sans-serif;cursor:pointer}
.facet-chip.active{background:var(--accent);color:#fff;border-color:var(--accent)}
.table-scroll{overflow-x:auto;border:1px solid var(--line);background:var(--surface)}
table.grid{width:100%;border-collapse:collapse;font:12.5px/1.4 ui-sans-serif,system-ui,sans-serif}
table.grid th,table.grid td{padding:7px 10px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
table.grid th{cursor:pointer;font-weight:600;color:var(--muted);background:var(--bg);position:sticky;top:0}
.num{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums;text-align:right}
.kpi-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:14px}
.kpi-card{background:var(--surface);border:1px solid var(--line);padding:14px 16px}
.kpi-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px}
.kpi-name{font:600 13px/1.2 ui-sans-serif,system-ui,sans-serif}
.badge{font:600 10px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;padding:2px 6px;border-radius:3px;border:1px solid var(--line);color:var(--muted)}
.badge-ratio,.badge-snapshot,.badge-nonAdditive{color:var(--ok);border-color:var(--ok)}
.kpi-value{font-size:24px;font-weight:600;text-align:left;margin:4px 0}
.kpi-sub{font:11.5px/1.3 ui-sans-serif,system-ui,sans-serif;color:var(--muted);margin-bottom:8px}
.code-box{background:var(--surface);border:1px solid var(--line);padding:12px 14px;overflow-x:auto;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;margin:8px 0 18px}
.muted{color:var(--muted);font:12.5px/1.4 ui-sans-serif,system-ui,sans-serif}
.err{color:var(--err);font:12.5px/1.4 ui-sans-serif,system-ui,sans-serif}
h2{font-size:15px;font-weight:600;margin:18px 0 8px}
</style>
</head>
<body>
<header>
  <div>
    <h1>${escHtml(meta.title)}</h1>
    <div class="subtitle">chdf zero-CDN Tufte-slate explorer · Measure.kind-safe · L8 parameterized</div>
  </div>
  <div id="row-count" class="subtitle"></div>
</header>
<nav role="tablist">
  <button type="button" role="tab" data-tab-btn="explorer" aria-selected="true">Explorer</button>
  <button type="button" role="tab" data-tab-btn="metrics" aria-selected="false">Metrics</button>
  <button type="button" role="tab" data-tab-btn="code" aria-selected="false">Code &amp; Seal</button>
  <button type="button" role="tab" data-tab-btn="ops" aria-selected="false">Ops &amp; Migrations</button>
</nav>
<main>
  <section data-tab-panel="explorer">
    <div class="toolbar">
      <label class="muted">Table <select id="table-select">${tableOptionsHtml}</select></label>
      <input id="search-input" type="search" placeholder="Filter rows…">
      <button type="button" id="clear-filters" class="btn">Clear filters</button>
    </div>
    <div class="explorer-grid">
      <aside id="facets"></aside>
      <div id="table-wrap" class="table-scroll"></div>
    </div>
  </section>
  <section data-tab-panel="metrics" hidden>
    <h2>Key Metrics &amp; Sparklines</h2>
    <p class="muted">Ratios are recomputed as sum(numerator)/sum(denominator); snapshot and non-additive measures are never summed.</p>
    <div id="kpi-grid" class="kpi-grid">${kpiCardsHtml}</div>
  </section>
  <section data-tab-panel="code" hidden>
    <h2>Canonical chdf DSL</h2>
    <pre class="code-box">${escHtml(meta.dslSnippet)}</pre>
    <h2>Read-Only SQL</h2>
    <pre class="code-box">${escHtml(meta.sqlSnippet)}</pre>
    <h2>Seal Snippet</h2>
    <pre class="code-box">${escHtml(meta.sealSnippet)}</pre>
  </section>
  <section data-tab-panel="ops" hidden>
    <h2>Catalog Tables</h2>
    ${opsTablesHtml ? `<div class="table-scroll"><table class="grid"><thead><tr><th>Table</th><th>Engine</th><th class="num">Columns</th><th>Sorting Key</th></tr></thead><tbody>${opsTablesHtml}</tbody></table></div>` : `<p class="muted">No catalog metadata supplied.</p>`}
    <h2>Migrations</h2>
    ${migrationsHtml}
  </section>
</main>
<script>${inlineScript}</script>
</body>
</html>
`;
  return { html, csp };
}

function buildDefaultSnippets(tableName: string, dims: readonly string[], measures: readonly HybridPreaggMeasureSpec[], sqlOverride?: string): {
  readonly dsl: string;
  readonly sql: string;
  readonly seal: string;
} {
  const parts = tableName.split(".");
  const db = parts.length === 2 ? parts[0]! : "default";
  const tbl = parts.length === 2 ? parts[1]! : tableName;
  const dsl = [
    `import { catalog } from "@chdf/chdf";`,
    `const q = db.${db}.${tbl}`,
    dims.length ? `  .groupBy(${dims.map((d) => JSON.stringify(d)).join(", ")})` : `  .limit(100)`,
    measures.length && dims.length
      ? `  .agg((r) => ({ ${measures.filter((m) => m.kind === "additive").map((m) => `${m.name}: r.${m.column ?? m.name}.sum()`).join(", ") || "n: count()"} }));`
      : `  ;`,
  ].join("\n");
  const sql = sqlOverride ?? `SELECT * FROM ${assertSafeTableName(tableName)} LIMIT 100 SETTINGS readonly = 1`;
  const sealSnippet = [
    `import { seal } from "@chdf/chdf/seal";`,
    `const bundle = seal({ ${tbl}: q }, { target: "static", staticFormat: "json" });`,
    `// Or deploy live endpoints:`,
    `// const out = seal({ ${tbl}: q }, { target: "endpoints" });`,
  ].join("\n");
  return { dsl, sql, seal: sealSnippet };
}

/**
 * Create a pure Web-Fetch handler serving a zero-CDN, CSP-safe Tufte-slate interactive explorer
 * plus JSON API endpoints (`/api/meta`, `/api/query`, `/api/facets`, `/api/kpis`, `/api/ops`, `/health`) (ADR 0249).
 */
export const createExploreHandler: (
  source: ExploreSource,
  options?: ExploreHandlerOptions,
) => (req: Request) => Promise<Response> = /* @__PURE__ */ takes(
  "createExploreHandler",
  "2 title initialTab basePath table dimensions measures timeColumn policy ops catalog cors maxRows dslSnippet sqlSnippet sealSnippet",
  (source: ExploreSource, options: ExploreHandlerOptions = {}): ((req: Request) => Promise<Response>) => {
    const title = options.title ?? "chdf explore";
    const initialTab: ExploreTab = options.initialTab ?? "explorer";
    const basePath = (options.basePath ?? "/").replace(/\/+$/, "") || "/";
    const maxRows = options.maxRows ?? 500;
    const allowCors = options.cors === true;

    const srcObj = isPlainRecord(source) && !isSealedClientLike(source) && !isLocalFrameLike(source) && !isTableLike(source) && !("query" in source && typeof (source as MosaicConnector).query === "function")
      ? (source as {
          readonly connector?: HybridPreaggConnector;
          readonly tables?: readonly ExploreTableDataset[];
          readonly model?: SemanticModel<any, any>;
          readonly catalog?: CatalogSnapshot;
          readonly ops?: ExploreOpsInfo;
          readonly sealedClient?: SealedClient<any>;
          readonly queries?: Readonly<Record<string, string>>;
        })
      : undefined;

    const catalogSnap = options.catalog ?? srcObj?.catalog;
    const model = srcObj?.model;
    const explicitTables = srcObj?.tables;

    const baseConnector: HybridPreaggConnector | undefined =
      srcObj?.connector
        ? srcObj.connector
        : !srcObj && source && typeof source === "object" && "hydrate" in source && typeof (source as HybridPreaggConnector).query === "function"
          ? (source as HybridPreaggConnector)
          : undefined;

    const staticTableMap = new Map<string, ExploreTableDataset>();
    if (explicitTables) {
      for (const td of explicitTables) staticTableMap.set(td.name, td);
    }

    const fallbackRowsPromise = (async (): Promise<readonly Readonly<Record<string, unknown>>[]> => {
      if (baseConnector) {
        const res = await baseConnector.query({ type: "json", limit: maxRows });
        return Array.isArray(res) ? (res as readonly Readonly<Record<string, unknown>>[]) : [];
      }
      if (Array.isArray(source)) return source.map((r) => normalizeRow(r as Readonly<Record<string, unknown>>));
      if (isTableLike(source)) return rowsFromTable(source);
      if (isLocalFrameLike(source)) return rowsFromTable(source.limit(maxRows).collect());
      const sealedCli = srcObj?.sealedClient ?? (isSealedClientLike(source) ? source : undefined);
      if (sealedCli) {
        const firstAlias = options.table ?? Object.keys(sealedCli.queries)[0];
        if (!firstAlias) return [];
        const tbl = await sealedCli.run(firstAlias);
        return rowsFromTable(tbl);
      }
      if (isConnectionLike(source) && options.table) {
        const conn = createHybridPreaggConnector(source, {
          table: options.table,
          ...(options.dimensions ? { dimensions: options.dimensions } : {}),
          ...(options.measures ? { measures: options.measures } : {}),
          ...(options.timeColumn ? { timeColumn: options.timeColumn } : {}),
          maxCubeRows: maxRows,
        });
        const res = await conn.query({ type: "json", limit: maxRows });
        return Array.isArray(res) ? (res as readonly Readonly<Record<string, unknown>>[]) : [];
      }
      return [];
    });

    let loadedSingleRows: readonly Readonly<Record<string, unknown>>[] | undefined;
    const ensureSingleRows = async (): Promise<readonly Readonly<Record<string, unknown>>[]> => {
      if (loadedSingleRows === undefined) loadedSingleRows = await fallbackRowsPromise();
      return loadedSingleRows;
    };

    const resolveOps = (): ExploreOpsInfo => {
      const merged: ExploreOpsInfo = options.ops ?? srcObj?.ops ?? {};
      if (!merged.tables && catalogSnap) {
        return {
          ...merged,
          tables: catalogSnap.tables.map((t) => ({
            database: t.database,
            table: t.table,
            engine: t.engine,
            columns: t.columns.length,
            sortingKey: t.columns.filter((c) => c.keys?.sorting).map((c) => c.name),
          })),
        };
      }
      return merged;
    };

    const resolveDataset = async (requestedTable?: string): Promise<{
      readonly name: string;
      readonly rows: readonly Readonly<Record<string, unknown>>[];
      readonly dimensions: readonly string[];
      readonly measures: readonly HybridPreaggMeasureSpec[];
      readonly timeColumn?: string;
      readonly dsl: string;
      readonly sql: string;
      readonly seal: string;
      readonly tablesList: readonly { readonly name: string; readonly columns: readonly { readonly name: string; readonly type?: string }[]; readonly dimensions: readonly string[]; readonly measures: readonly HybridPreaggMeasureSpec[]; readonly timeColumn?: string }[];
    }> => {
      const sealedCli = srcObj?.sealedClient ?? (isSealedClientLike(source) ? source : undefined);
      if (explicitTables && explicitTables.length > 0) {
        const active = (requestedTable && staticTableMap.get(requestedTable)) || explicitTables[0]!;
        const inferred = inferDimensionsAndMeasures(active.rows, active.dimensions ?? options.dimensions, active.measures ?? options.measures);
        const snips = buildDefaultSnippets(active.name, inferred.dimensions, inferred.measures, active.sql ?? options.sqlSnippet);
        const tablesList = explicitTables.map((t) => {
          const inf = inferDimensionsAndMeasures(t.rows, t.dimensions, t.measures);
          return {
            name: t.name,
            columns: t.columns ?? inferColumns(t.rows),
            dimensions: inf.dimensions,
            measures: inf.measures,
            ...(t.timeColumn ? { timeColumn: t.timeColumn } : {}),
          };
        });
        return {
          name: active.name,
          rows: active.rows,
          dimensions: inferred.dimensions,
          measures: inferred.measures,
          timeColumn: active.timeColumn ?? options.timeColumn,
          dsl: active.dsl ?? options.dslSnippet ?? snips.dsl,
          sql: active.sql ?? options.sqlSnippet ?? snips.sql,
          seal: active.sealSnippet ?? options.sealSnippet ?? snips.seal,
          tablesList,
        };
      }

      if (sealedCli) {
        const aliases = Object.keys(sealedCli.queries);
        const activeAlias = requestedTable && aliases.includes(requestedTable) ? requestedTable : (options.table && aliases.includes(options.table) ? options.table : aliases[0] ?? "query");
        const rows = aliases.includes(activeAlias) ? rowsFromTable(await sealedCli.run(activeAlias)) : [];
        const inferred = inferDimensionsAndMeasures(rows, options.dimensions, options.measures);
        const snips = buildDefaultSnippets(activeAlias, inferred.dimensions, inferred.measures, options.sqlSnippet);
        return {
          name: activeAlias,
          rows,
          dimensions: inferred.dimensions,
          measures: inferred.measures,
          timeColumn: options.timeColumn,
          dsl: options.dslSnippet ?? snips.dsl,
          sql: options.sqlSnippet ?? `-- Sealed query: ${activeAlias} (SQL locked server-side)`,
          seal: options.sealSnippet ?? snips.seal,
          tablesList: aliases.map((a) => ({
            name: a,
            columns: sealedCli.queries[a]!.columns,
            dimensions: inferred.dimensions,
            measures: inferred.measures,
          })),
        };
      }

      const defaultName = options.table ?? (catalogSnap?.tables[0] ? `${catalogSnap.tables[0].database}.${catalogSnap.tables[0].table}` : "data");
      const rows = await ensureSingleRows();
      const baseMeasures = baseConnector ? Object.values(baseConnector.measureMeta) : undefined;
      const inferred = inferDimensionsAndMeasures(rows, options.dimensions, options.measures ?? baseMeasures);
      const sourceSql = baseConnector?.cube()?.sourceSql;
      const snips = buildDefaultSnippets(defaultName, inferred.dimensions, inferred.measures, options.sqlSnippet ?? sourceSql);
      return {
        name: requestedTable || defaultName,
        rows,
        dimensions: inferred.dimensions,
        measures: inferred.measures,
        timeColumn: options.timeColumn ?? baseConnector?.cube()?.timeColumn,
        dsl: options.dslSnippet ?? snips.dsl,
        sql: options.sqlSnippet ?? sourceSql ?? snips.sql,
        seal: options.sealSnippet ?? snips.seal,
        tablesList: [
          {
            name: defaultName,
            columns: inferColumns(rows),
            dimensions: inferred.dimensions,
            measures: inferred.measures,
            ...(options.timeColumn ? { timeColumn: options.timeColumn } : {}),
          },
        ],
      };
    };

    const jsonResp = (status: number, body: unknown): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          ...(allowCors ? { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" } : {}),
        },
      });

    const filterAndSort = (
      rows: readonly Readonly<Record<string, unknown>>[],
      url: URL,
      defaultTable: string,
    ): {
      readonly rows: readonly Readonly<Record<string, unknown>>[];
      readonly allFiltered: readonly Readonly<Record<string, unknown>>[];
      readonly total: number;
    } => {
      const sp = new URLSearchParams(url.searchParams);
      const searchText = (sp.get("q") ?? "").trim().toLowerCase();
      sp.delete("q");
      sp.delete("tab");
      if (!sp.has("from")) sp.set("from", defaultTable);
      const req = model ? searchParamsToRequest(sp, model, options.policy) : searchParamsToRequest(sp, undefined, options.policy);
      const filters = normalizeFilterInput(req.where);
      let out = filters.length > 0 ? rows.filter((r) => filters.every((f) => matchWhereExpr(r, f))) : [...rows];
      if (searchText) {
        out = out.filter((r) => Object.values(r).some((v) => v !== null && v !== undefined && String(v).toLowerCase().includes(searchText)));
      }
      const total = out.length;
      if (req.orderBy?.length) {
        out = [...out].sort((a, b) => {
          for (const item of req.orderBy!) {
            const by = typeof item === "string" ? item : item.by;
            const dir = typeof item === "string" ? "asc" : (item.dir ?? "asc");
            const cmp = compareScalar(a[by], b[by]);
            if (cmp !== 0) return dir === "desc" ? -cmp : cmp;
          }
          return 0;
        });
      }
      const limit = Math.min(req.limit ?? maxRows, maxRows);
      const offset = req.offset ?? 0;
      return { rows: out.slice(offset, offset + limit), allFiltered: out, total };
    };

    return async (request: Request): Promise<Response> => {
      if (request.method === "OPTIONS" && allowCors) {
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, OPTIONS",
          },
        });
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResp(405, { ok: false, code: "E-METHOD", message: "Explore handler accepts GET only." });
      }
      const url = new URL(request.url);
      let pathname = url.pathname;
      if (basePath !== "/" && pathname.startsWith(basePath)) {
        pathname = pathname.slice(basePath.length) || "/";
      }

      try {
        if (pathname === "/health") {
          return jsonResp(200, { ok: true, title, initialTab });
        }

        const requestedTable = url.searchParams.get("from") ?? undefined;
        if (pathname === "/api/ops") {
          return jsonResp(200, { ok: true, ops: resolveOps() });
        }
        if (pathname === "/api/meta") {
          const ds = await resolveDataset(requestedTable);
          return jsonResp(200, {
            ok: true,
            title,
            initialTab,
            tables: ds.tablesList,
            dimensions: ds.dimensions,
            measures: ds.measures,
            dsl: ds.dsl,
            sql: ds.sql,
            seal: ds.seal,
            ops: resolveOps(),
            ...(baseConnector ? { stats: baseConnector.stats() } : {}),
          });
        }
        if (pathname === "/api/query") {
          const ds = await resolveDataset(requestedTable);
          const { rows, total } = filterAndSort(ds.rows, url, ds.name);
          return jsonResp(200, { ok: true, table: ds.name, rows, total });
        }
        if (pathname === "/api/facets") {
          const ds = await resolveDataset(requestedTable);
          const { allFiltered } = filterAndSort(ds.rows, url, ds.name);
          const facets: Record<string, readonly { readonly value: string; readonly count: number }[]> = {};
          for (const dim of ds.dimensions.slice(0, 8)) {
            const counts = new Map<string, number>();
            for (const r of allFiltered) {
              const v = r[dim];
              const k = v === null || v === undefined ? "∅" : String(v);
              counts.set(k, (counts.get(k) ?? 0) + 1);
            }
            facets[dim] = [...counts.entries()]
              .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
              .slice(0, 12)
              .map(([value, count]) => ({ value, count }));
          }
          return jsonResp(200, { ok: true, facets });
        }
        if (pathname === "/api/kpis") {
          const ds = await resolveDataset(requestedTable);
          const { allFiltered } = filterAndSort(ds.rows, url, ds.name);
          const kpis = computeKpis(allFiltered, ds.measures, ds.timeColumn);
          return jsonResp(200, { ok: true, kpis });
        }
        if (pathname === "/" || pathname === "/index.html") {
          const ds = await resolveDataset(requestedTable);
          const kpis = computeKpis(ds.rows, ds.measures, ds.timeColumn);
          const { html, csp } = buildExploreHtml({
            title,
            initialTab,
            basePath,
            tables: ds.tablesList,
            kpis,
            dslSnippet: ds.dsl,
            sqlSnippet: ds.sql,
            sealSnippet: ds.seal,
            ops: resolveOps(),
          });
          return new Response(html, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": csp,
              "x-content-type-options": "nosniff",
              "x-frame-options": "DENY",
              "referrer-policy": "no-referrer",
              "cache-control": "no-store",
            },
          });
        }
        return jsonResp(404, { ok: false, code: "E-NAME", message: `Unknown explore route ${pathname}.` });
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "E-TYPE";
        const message = err instanceof Error ? err.message : String(err);
        return jsonResp(400, { ok: false, code, message });
      }
    };
  },
);
