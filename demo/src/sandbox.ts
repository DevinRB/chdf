// Safe sandbox evaluator for the interactive chdf playground:
// - Synchronous zero-network offline compilation (<2 ms) with terminal capture (values/describe/head/show/collect/one/maybeOne/count/exists)
// - Live execution against a chdf Connection with budget guard, client caching, and result normalization
// - Direct re-export of browser-safe synchronous `seal()` from `src/seal.ts` (zero `node:*` imports)

import type {
  Advisory,
  AnyFrame,
  BindValue,
  BoundParam,
  Catalog,
  CatalogSnapshot,
  CausalCertificate,
  ChDtype,
  Codec,
  ColumnOrigin,
  CompiledQuery,
  Connection,
  DescribeOptions,
  Domain,
  Estimate,
  ExecOptions,
  FrameInfo,
  FrameRoles,
  LocalFrame,
  ModelDescription,
  NodePath,
  Profile,
  QueryBudget,
  QueryProgress,
  ResultColumn,
  ResultMeta,
  SchemaSpec,
  SealOutput,
  SealTarget,
  SourceMapEntry,
  Table,
  ValueList,
  ValuesOptions,
} from "../../spec/contracts.ts";
import { DEFAULT_DISCOVERY_ROWS } from "../../src/cache.ts";
import { parseDtype } from "../../src/dtype.ts";
import { ChdfError, fail, notYet } from "../../src/errors.ts";
import {
  Fr,
  Table as FrameTable,
  attachFrame,
  boundFrame,
  cacheOf,
  type FrameExecutor,
} from "../../src/frame.ts";
import "../../src/guide-packs.ts";
import { functionDocs, guide, help, lookupDoc, searchDocs } from "../../src/guide.ts";
import {
  aggFn,
  ago,
  agoDate,
  all,
  any,
  asc,
  build,
  canonicalize,
  catalog as buildCatalog,
  coalesce,
  concat,
  concatWs,
  count,
  createModel,
  cumeDist,
  decodeCursor,
  denseRank,
  desc,
  dictGet,
  encodeCursor,
  exact,
  expr,
  fn,
  formatSql,
  fromRequest,
  geo,
  greatest,
  law,
  least,
  lit,
  loadPlan,
  now,
  nthValue,
  ntile,
  param,
  parseSource,
  percentRank,
  planHash,
  rank,
  rolesOf,
  rollup,
  rowNumber,
  safeValidateRequest,
  semanticOverlay,
  sql,
  subquery,
  summarize,
  t,
  tableRef,
  toLocal,
  toSource,
  cols,
  externalTable,
  camelCasePlugin,
  tenantRlsPlugin,
  ts,
  validateRequest,
  when,
  where,
  window as windowBuilder,
  windowFunnel,
  wireParams,
} from "../../src/index.ts";
import {
  defineTable,
  mapToLocalEngine,
  planMigration,
  snapshotFromTables,
  snapshotToDdl,
} from "../../src/ddl.ts";
import {
  fromArrow,
  fromCsv,
  fromJson,
  fromNdjson,
  fromRows,
  fromTsv,
  toCsv,
  toJson,
  toJsonSchema,
  toMarkdown,
  toNdjson,
  toSerializableRows,
  toTsv,
} from "../../src/io.ts";
import { createMcpServer, toAiTools, toLlmTools } from "../../src/mcp.ts";
import { parquetToLocal, readParquet, readParquetMetadata, writeParquet } from "../../src/parquet.ts";
import { createHybridPreaggConnector, requestToSearchParams, searchParamsToRequest } from "../../src/mosaic.ts";
import { fromOssie, toOssie } from "../../src/ossie.ts";
import { compileDataChecks, fromOdcs, toOdcs } from "../../src/contracts-odcs.ts";
import { defineAudienceView, renderAudienceHtml } from "../../src/audience.ts";
import { adaptiveExecute, openIcebergTable } from "../../src/lake.ts";
import {
  createSealedResource,
  sealedInfiniteQueryOptions,
  sealedQueryKey,
  sealedQueryOptions,
} from "../../src/react.ts";
import {
  catalogTable,
  deltaLake,
  deltaLakeExpr,
  file,
  fileExpr,
  fromDdl,
  fromStandardSchema,
  iceberg,
  icebergExpr,
  icebergS3,
  icebergS3Expr,
  mysql,
  mysqlExpr,
  postgres,
  postgresExpr,
  r2,
  r2Expr,
  s3,
  s3Expr,
  s3Tables,
  s3TablesCatalogDDL,
  S3_VIRTUAL_COLUMNS,
  sqlite,
  sqliteExpr,
  url,
  urlExpr,
} from "../../src/sources.ts";
import { versionOf } from "../../src/catalog.ts";
import { buildConnection } from "../../src/connect.ts";
import { analytics } from "../../src/packs/analytics.ts";
import { futures } from "../../src/packs/futures.ts";
import { genai } from "../../src/packs/genai.ts";
import { macro } from "../../src/packs/macro.ts";
import { ops } from "../../src/packs/ops.ts";
import { otel } from "../../src/packs/otel.ts";
import { qf } from "../../src/packs/qf.ts";
import { defaultCapabilities } from "../../src/probe.ts";
import { typesOf } from "../../src/pull.ts";
import type { PlanNode } from "../../src/plan.ts";
import { unwrapDtype } from "../../src/result.ts";
import { createReceipt, createReceiptLedger, hashPayload, verifyReceipt, verifyReceiptChain } from "../../src/receipt.ts";
import {
  compWeighting,
  distanceDecay,
  fromGeoJsonGeometry,
  geoBboxFilter,
  geoCrosswalk,
  guardCoords,
  guardH3,
  h3Index,
  hotspotsGetisOrd,
  idwWeight,
  lonLatToTile,
  mvtTileQuery,
  nearestNeighbors,
  parseWkb,
  parseWkt,
  safeToH3,
  slippyTileBbox,
  spatialAccessibility,
  spatialDensity,
  spatialJoin,
  toGeoJsonGeometry,
  toWkb,
  toWkt,
  weightedCentroid,
} from "../../src/geo.ts";
import { emitFelderaSql, lineageOf, planDiff, planIncrementalization, seal, synthesizeBackfill, synthesizeMv } from "../../src/seal.ts";
import { createSealedHandler } from "../../src/sealed.ts";
import { localFrameData } from "../../src/semantics.ts";
import { quote as quoteIdent, type Compiled } from "../../src/sql.ts";
import { isPlainObject } from "../../src/takes.ts";
import {
  annotateCanonicalSource,
  formatCell,
  formatCompiledSummary,
  formatFrameSummary,
  formatSqlWithMap,
  formatTablePreview,
} from "./format.ts";

// ---- Public types -----------------------------------------------------------

export interface SandboxParam {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly many: boolean;
  readonly column?: ColumnOrigin;
  readonly domain?: Domain;
  readonly boundValue?: unknown;
}

export type CaptureMethod =
  | "values"
  | "describe"
  | "head"
  | "show"
  | "collect"
  | "one"
  | "maybeOne"
  | "count"
  | "exists"
  | "scalar"
  | "estimate"
  | "explain"
  | "schema";

export type SandboxAction =
  | { readonly kind: "frame"; readonly frame: AnyFrame }
  | { readonly kind: "terminal"; readonly method: CaptureMethod; readonly frame: AnyFrame; readonly args: readonly unknown[] }
  | { readonly kind: "local"; readonly table: Table }
  | { readonly kind: "seal"; readonly output: SealOutput }
  | { readonly kind: "value"; readonly value: unknown };

export interface FormattedSqlSpan extends SourceMapEntry {
  readonly start: number;
  readonly end: number;
}

export interface PrimaryTableInfo {
  readonly database: string;
  readonly table: string;
  readonly rows?: bigint;
}

export interface SandboxError {
  readonly code: string;
  readonly message: string;
  readonly suggestion?: string;
  readonly expression?: string;
  readonly verb?: number;
  readonly path?: NodePath;
  readonly estimate?: Estimate;
  readonly server?: { readonly code: number; readonly message: string; readonly queryId: string };
  readonly kind: "chdf" | "syntax" | "runtime";
}

export interface CompileOutcome {
  readonly ok: boolean;
  readonly compileMs: number;
  readonly catalogVersion: string;
  readonly irVersion?: string;
  readonly canonicalPlanJson?: string;
  readonly action?: SandboxAction;
  readonly primaryTable?: PrimaryTableInfo;
  readonly sql?: string;
  readonly rawSql?: string;
  readonly map?: readonly FormattedSqlSpan[];
  readonly compiled?: CompiledQuery;
  readonly params?: readonly SandboxParam[];
  readonly boundParams?: readonly BoundParam[];
  readonly advisories?: readonly Advisory[];
  readonly causal?: CausalCertificate;
  readonly roles?: FrameRoles;
  readonly info?: FrameInfo;
  readonly canonicalSource?: string;
  readonly rawCanonicalSource?: string;
  readonly planHash?: string;
  readonly frameSummary?: string;
  readonly compiledSummary?: string;
  readonly sealPreview?: SealOutput;
  readonly sealError?: string;
  readonly models?: readonly ModelDescription[];
  readonly consoleText?: string;
  readonly error?: SandboxError;
}

export interface LiveExecOptions {
  readonly boundParams?: Readonly<Record<string, unknown>>;
  readonly budget?: QueryBudget;
  readonly useCache?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (p: QueryProgress) => void;
  readonly uploadedTable?: Table | null;
}

export interface LiveRunOutcome {
  readonly ok: boolean;
  readonly kind: "table" | "values" | "profile" | "scalar" | "explain" | "schema" | "estimate" | "value" | "error";
  readonly elapsedMs: number;
  readonly table?: Table;
  readonly valueList?: ValueList;
  readonly profile?: Profile;
  readonly scalar?: unknown;
  readonly text?: string;
  readonly estimate?: Estimate;
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly columns: readonly ResultColumn[];
  readonly meta?: ResultMeta;
  readonly stats?: ResultMeta["stats"];
  readonly codec?: Codec;
  readonly primaryTable?: PrimaryTableInfo;
  readonly consoleText: string;
  readonly sql?: string;
  readonly sealManifest?: SealOutput;
  readonly sealError?: string;
  readonly error?: SandboxError;
}

// ---- Timing helper ----------------------------------------------------------

const nowMs = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

// ---- Browser-safe `seal()` (re-exported directly from `src/seal.ts`) --------

export { seal };

/** Seal a single frame safely for UI display, returning `{ output }` or `{ error }` without throwing. */
export function sealFramePreview(
  frame: AnyFrame,
  options?: { readonly alias?: string; readonly target?: SealTarget },
): { readonly output?: SealOutput; readonly error?: string } {
  try {
    const output = seal(
      { [options?.alias ?? "query"]: frame },
      { target: options?.target ?? "endpoints" },
    );
    return { output };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// ---- Dynamic Monaco Catalog & Uploaded Table Type Declarations --------------

const escapeJsDocComment = (text: string): string =>
  text.replace(/\*\//g, "*\\/").replace(/[\r\n\u2028\u2029]+/g, " ");

/**
 * Render ambient TypeScript declarations (`export type <typeName> = { ... }`) for any
 * introspected `CatalogSnapshot` using pure `typesOf()` from `src/pull.ts` (L10).
 */
export function formatCatalogTypesDts(
  snapshot: CatalogSnapshot,
  options?: { readonly typeName?: string; readonly contracts?: string; readonly docs?: boolean },
): string {
  return typesOf(
    snapshot,
    options?.typeName ?? "Playground",
    options?.contracts ?? "chdf",
    { docs: options?.docs ?? true },
  );
}

/**
 * Render ambient Monaco `.d.ts` declarations exposing `uploaded: Table<S>` and
 * `uploadedFrame: LocalFrame<S>` for a dropped or uploaded local file table (L10).
 */
export function formatUploadedTypesDts(table: Table, fileName?: string): string {
  const synthTables = [
    {
      database: "local",
      table: "uploaded",
      engine: "Memory",
      sortingKey: [] as const,
      primaryKey: [] as const,
      columns: table.columns.map((c, idx) => ({
        name: c.name,
        position: idx + 1,
        typeText: c.typeText,
        dtype: c.dtype ?? parseDtype(c.typeText),
        keys: { sorting: false, primary: false, partition: false, sampling: false },
        domain: {},
      })),
      constraints: [] as const,
      roles: { inferred: {}, annotated: {} },
    },
  ];
  const synthSnapshot: CatalogSnapshot = {
    snapshotVersion: "0.5",
    serverVersion: "local",
    pulledAt: "1970-01-01T00:00:00Z",
    catalogVersion: versionOf(synthTables),
    tables: synthTables,
    dictionaries: [],
  };
  const catalogDts = typesOf(synthSnapshot, "UploadedCatalog", "chdf", { docs: false });
  const label = fileName ? `${escapeJsDocComment(fileName)}, ${table.numRows} rows` : `${table.numRows} rows`;
  return [
    `import type { LocalFrame, Table } from "chdf";`,
    catalogDts.trimEnd(),
    ``,
    `declare global {`,
    `  /** Uploaded local file table (${label}). */`,
    `  const uploaded: Table<UploadedCatalog["local"]["uploaded"]>;`,
    `  /** Zero-network LocalFrame over the uploaded file (${label}). */`,
    `  const uploadedFrame: LocalFrame<UploadedCatalog["local"]["uploaded"]>;`,
    `}`,
    ``,
    `export {};`,
    ``,
  ].join("\n");
}

// ---- TypeScript/JS statement preparer ---------------------------------------

interface JsToken {
  readonly kind: "word" | "punct" | "semi" | "nl" | "block" | "literal";
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function skipString(code: string, start: number, quote: string): number {
  let i = start + 1;
  const n = code.length;
  while (i < n) {
    const ch = code[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && code[i + 1] === "{") {
      i = skipBalanced(code, i + 1, "{", "}");
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return n;
}

function skipBalanced(code: string, start: number, open: string, close: string): number {
  let depth = 0;
  let i = start;
  const n = code.length;
  while (i < n) {
    const ch = code[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipString(code, i, ch);
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end >= 0 ? end + 2 : n;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return n;
}

/** Lex top-level tokens while collapsing nested `(...)`, `[...]`, `{...}` into single chunks. */
function lexTopLevel(code: string): JsToken[] {
  const out: JsToken[] = [];
  const n = code.length;
  let i = 0;
  while (i < n) {
    const ch = code[i]!;
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "\n") {
      out.push({ kind: "nl", text: "\n", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end >= 0 ? end + 2 : n;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = skipString(code, i, ch);
      out.push({ kind: "literal", text: code.slice(i, end), start: i, end });
      i = end;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      const close = ch === "(" ? ")" : ch === "[" ? "]" : "}";
      const end = skipBalanced(code, i, ch, close);
      out.push({ kind: "block", text: code.slice(i, end), start: i, end });
      i = end;
      continue;
    }
    if (ch === ";") {
      out.push({ kind: "semi", text: ";", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(code[j]!)) j++;
      out.push({ kind: "word", text: code.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9a-zA-Z._]/.test(code[j]!)) j++;
      out.push({ kind: "literal", text: code.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    const two = code.slice(i, i + 2);
    const three = code.slice(i, i + 3);
    if (three === "===" || three === "!==" || three === "..." || three === "??=") {
      out.push({ kind: "punct", text: three, start: i, end: i + 3 });
      i += 3;
      continue;
    }
    if (two === "=>" || two === "?." || two === "&&" || two === "||" || two === "??" || two === "==" || two === "!=" || two === "<=" || two === ">=") {
      out.push({ kind: "punct", text: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }
    out.push({ kind: "punct", text: ch, start: i, end: i + 1 });
    i++;
  }
  return out;
}

const CONTINUES_PREV = new Set(["=", ",", ".", "?.", "+", "-", "*", "/", "%", "?", ":", "&&", "||", "??", "=>", "==", "===", "!=", "!==", "<", "<=", ">", ">=", "|", "&", "^"]);
const CONTINUES_NEXT = new Set([".", "?.", ",", "+", "-", "*", "/", "%", "?", ":", "&&", "||", "??", "==", "===", "!=", "!==", "<", "<=", ">", ">=", "|", "&", "^", "="]);
const STMT_STARTERS = new Set(["const", "let", "var", "function", "class", "return", "throw", "if", "for", "while", "try", "switch", "import", "export"]);
const NON_EXPR_STARTERS = new Set(["return", "throw", "if", "for", "while", "try", "switch", "class", "function"]);

function splitTopLevelStatements(code: string): string[] {
  const toks = lexTopLevel(code);
  const stmts: string[] = [];
  let stmtStart = -1;
  let prevSig: JsToken | undefined;
  let seenNewline = false;

  const flush = (endPos: number): void => {
    if (stmtStart >= 0 && endPos > stmtStart) {
      const piece = code.slice(stmtStart, endPos).trim();
      if (piece) stmts.push(piece);
    }
    stmtStart = -1;
    prevSig = undefined;
    seenNewline = false;
  };

  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]!;
    if (tok.kind === "nl") {
      seenNewline = true;
      continue;
    }
    if (tok.kind === "semi") {
      if (stmtStart >= 0 && prevSig) flush(prevSig.end);
      else {
        stmtStart = -1;
        prevSig = undefined;
        seenNewline = false;
      }
      continue;
    }

    // Detect ASI statement boundaries across newlines at depth 0
    if (stmtStart >= 0 && seenNewline && prevSig) {
      const prevEndsChain =
        prevSig.kind === "punct" && CONTINUES_PREV.has(prevSig.text);
      const prevIsKeywordExpectingExpr =
        prevSig.kind === "word" &&
        (prevSig.text === "return" || prevSig.text === "await" || prevSig.text === "const" || prevSig.text === "let" || prevSig.text === "var" || prevSig.text === "export");
      const nextContinues =
        (tok.kind === "punct" && CONTINUES_NEXT.has(tok.text)) ||
        (tok.kind === "block" && (tok.text.startsWith("(") || tok.text.startsWith("[")));
      const nextStartsStmt =
        (tok.kind === "word" && STMT_STARTERS.has(tok.text)) ||
        (!prevEndsChain && !prevIsKeywordExpectingExpr && !nextContinues && (prevSig.kind === "block" || prevSig.kind === "literal" || prevSig.kind === "word"));
      if (nextStartsStmt) {
        flush(prevSig.end);
      }
    }

    if (stmtStart < 0) stmtStart = tok.start;
    prevSig = tok;
    seenNewline = false;
  }

  if (stmtStart >= 0 && prevSig) flush(prevSig.end);
  return stmts;
}

function stripLeadingAwait(stmt: string): string {
  return stmt.replace(/^await\s+/, "");
}

/**
 * Prepare transpiled JS code for execution inside `new Function(...)` or `AsyncFunction(...)`:
 * - Handles single-expression chains (`db.default.uk_price_paid.limit(5)`) with or without `;`
 * - Handles multi-statement snippets (`const base = ...; base.groupBy(...)`) by auto-returning the final expression
 * - Preserves explicit `return ...` statements
 * - Auto-returns the declared identifier if the final statement is `const q = ...`
 * - Ignores pasted top-level `import ...` statements cleanly
 */
export function prepareExecutableJs(
  jsCode: string,
  options?: { readonly stripAwait?: boolean },
): string {
  const rawStmts = splitTopLevelStatements(jsCode)
    .map((s) => s.replace(/^export\s+(?:default\s+)?/, "").trim())
    .filter((s) => s.length > 0 && !/^import\b/.test(s));

  const stmts = options?.stripAwait ? rawStmts.map(stripLeadingAwait) : rawStmts;
  if (stmts.length === 0) return "return undefined;";

  const prefix = stmts.slice(0, -1);
  const last = stmts[stmts.length - 1]!.replace(/;+\s*$/, "").trim();
  const prefixText = prefix.length ? `${prefix.join(";\n")};\n` : "";

  const firstWord = /^([A-Za-z_$][\w$]*)\b/.exec(last)?.[1];
  if (firstWord && NON_EXPR_STARTERS.has(firstWord)) {
    return `${prefixText}${last};`;
  }

  const declMatch = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(last);
  if (declMatch) {
    return `${prefixText}${last};\nreturn ${declMatch[1]!};`;
  }

  return `${prefixText}return (\n${last}\n);`;
}

// ---- Capture executor & error normalization ---------------------------------

const CAPTURE_TAG = "__chdfDemoAction" as const;

interface CapturedTerminal {
  readonly [CAPTURE_TAG]: CaptureMethod;
  readonly frame: Fr;
  readonly args: readonly unknown[];
}

function isCapturedTerminal(v: unknown): v is CapturedTerminal {
  return v !== null && typeof v === "object" && CAPTURE_TAG in v;
}

function isTableLike(v: unknown): v is Table {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as Table).numRows === "number" &&
    Array.isArray((v as Table).columns) &&
    typeof (v as Table).col === "function" &&
    typeof (v as Table).rows === "function"
  );
}

function isLocalFrameLike(v: unknown): v is LocalFrame {
  return (
    v !== null &&
    typeof v === "object" &&
    !(v instanceof Fr) &&
    (localFrameData(v) !== undefined ||
      (typeof (v as { collect?: unknown }).collect === "function" &&
        typeof (v as { head?: unknown }).head === "function" &&
        typeof (v as { info?: unknown }).info === "function" &&
        typeof (v as { roles?: unknown }).roles === "function"))
  );
}

function isValueListLike(v: unknown): v is ValueList {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as ValueList).column === "string" &&
    Array.isArray((v as ValueList).values) &&
    "domain" in v &&
    "meta" in v
  );
}

function isProfileLike(v: unknown): v is Profile {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as Profile).rows === "bigint" &&
    Array.isArray((v as Profile).columns) &&
    Array.isArray((v as Profile).approximate) &&
    "meta" in v
  );
}

function isEstimateLike(v: unknown): v is Estimate {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as Estimate).rows === "bigint" &&
    typeof (v as Estimate).marks === "bigint" &&
    typeof (v as Estimate).parts === "number" &&
    Array.isArray((v as Estimate).unknown)
  );
}

function isSealOutputLike(v: unknown): v is SealOutput {
  return (
    v !== null &&
    typeof v === "object" &&
    "manifest" in v &&
    "serverArtifact" in v &&
    Array.isArray((v as SealOutput).warnings)
  );
}

function extractSandboxError(err: unknown): SandboxError {
  if (err instanceof ChdfError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.suggestion ? { suggestion: err.suggestion } : {}),
      ...(err.expression !== undefined ? { expression: err.expression } : {}),
      ...(err.verb !== undefined ? { verb: err.verb } : {}),
      ...(err.path !== undefined ? { path: err.path } : {}),
      ...(err.estimate !== undefined ? { estimate: err.estimate } : {}),
      ...(err.server !== undefined ? { server: err.server } : {}),
      kind: "chdf",
    };
  }
  if (err instanceof SyntaxError) {
    return { code: "SYNTAX", message: err.message, kind: "syntax" };
  }
  if (err instanceof Error) {
    return { code: err.name || "ERROR", message: err.message, kind: "runtime" };
  }
  return { code: "ERROR", message: String(err), kind: "runtime" };
}

function extractPrimaryTable(frame: Fr, catalogInfo: ReturnType<Catalog["info"]>): PrimaryTableInfo | undefined {
  let cur: PlanNode | undefined = frame.node;
  while (cur) {
    if (cur.kind === "scan") {
      const scanNode = cur;
      const match = catalogInfo.tables.find((tb) => tb.database === scanNode.database && tb.table === scanNode.table);
      let rows: bigint | undefined;
      if (match?.rows !== undefined) {
        try {
          rows = BigInt(match.rows);
        } catch {
          rows = undefined;
        }
      }
      return { database: scanNode.database, table: scanNode.table, ...(rows !== undefined ? { rows } : {}) };
    }
    if ("source" in cur) cur = cur.source;
    else if ("left" in cur) cur = cur.left;
    else if ("inputs" in cur) cur = cur.inputs[0];
    else return undefined;
  }
  return undefined;
}

/** Coerce a UI string/unknown parameter value according to its ClickHouse parameter type. */
function coerceUiParamValue(raw: unknown, typeStr: string, many: boolean): BindValue {
  if (raw === undefined || raw === null) return raw;
  const inner = typeStr.replace(/^(?:Nullable|LowCardinality)\((.*)\)$/s, "$1").trim();
  if (many) {
    const arr = Array.isArray(raw)
      ? raw
      : typeof raw === "string"
        ? raw.split(",").map((s) => s.trim()).filter(Boolean)
        : [raw];
    return arr.map((el) => coerceUiParamValue(el, inner, false)) as BindValue;
  }
  if (typeof raw !== "string") return raw as BindValue;
  if (inner === "Bool") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  if (/^U?Int(?:8|16|32|64|128|256)$/.test(inner) && /^-?\d+$/.test(raw.trim())) {
    return BigInt(raw.trim());
  }
  if (/^Float(?:32|64)$/.test(inner) && raw.trim() !== "") {
    const num = Number(raw.trim());
    if (!Number.isNaN(num)) return num;
  }
  return raw;
}

/** Apply UI `boundParams` safely: ignore unused keys, omit blank optional params (S26). */
function applyBoundParams(
  frame: Fr,
  rawCompiled: Compiled,
  boundParams?: Readonly<Record<string, unknown>>,
): { readonly boundFrame: Fr; readonly params: readonly SandboxParam[] } {
  const bindings: Record<string, BindValue> = Object.create(null);
  const infoMap = new Map<string, { readonly column?: ColumnOrigin; readonly domain?: Domain }>();
  const rawUnbound = rawCompiled.unbound as readonly {
    readonly name: string;
    readonly type: string;
    readonly required: boolean;
    readonly many: boolean;
    readonly column?: ColumnOrigin;
    readonly domain?: Domain;
  }[];

  for (const u of rawUnbound) {
    infoMap.set(u.name, {
      ...(u.column ? { column: u.column } : {}),
      ...(u.domain ? { domain: u.domain } : {}),
    });
  }

  const sandboxParams: SandboxParam[] = [];
  for (const u of rawUnbound) {
    const hasKey = boundParams !== undefined && Object.prototype.hasOwnProperty.call(boundParams, u.name);
    const uiVal = hasKey ? boundParams![u.name] : undefined;
    let boundValue: unknown = undefined;

    if (!u.required && (uiVal === undefined || uiVal === "")) {
      // S26: omitting an optional parameter removes its criterion cleanly
      bindings[u.name] = undefined;
      boundValue = "";
    } else if (hasKey && uiVal !== undefined) {
      const innerType = u.type.replace(/^(?:Nullable|LowCardinality)\((.*)\)$/s, "$1");
      if (uiVal === "" && innerType !== "String" && !innerType.startsWith("FixedString")) {
        // Leave required non-string param unbound when input box is cleared
        boundValue = "";
      } else {
        const coerced = coerceUiParamValue(uiVal, u.type, u.many);
        bindings[u.name] = coerced;
        boundValue = uiVal;
      }
    }

    const extra = infoMap.get(u.name);
    sandboxParams.push({
      name: u.name,
      type: u.type,
      required: u.required,
      many: u.many,
      ...(extra?.column ? { column: extra.column } : {}),
      ...(extra?.domain ? { domain: extra.domain } : {}),
      ...(boundValue !== undefined ? { boundValue } : {}),
    });
  }

  const nextFrame = Object.keys(bindings).length > 0 ? frame.bind(bindings) : frame;
  return { boundFrame: nextFrame, params: sandboxParams };
}

function buildDescribePreviewSql(frame: Fr, rawOptions?: DescribeOptions<Record<string, never>>): {
  readonly sql: string;
  readonly compiled: Compiled;
  readonly baseFrame: Fr;
} {
  const opts = rawOptions ?? {};
  const top = opts.top === undefined ? 5 : opts.top;
  const exactDistinct = opts.exact === true;
  const isBounded = (opts.scan ?? "bounded") === "bounded";
  const allCols: readonly ResultColumn[] = frame.cols.map((c) => {
    const typeStr = c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text;
    return { name: c.name, typeText: typeStr, dtype: parseDtype(typeStr) };
  });
  let targetCols = allCols;
  if (opts.columns !== undefined) {
    if (!Array.isArray(opts.columns) || !opts.columns.length) {
      fail("E-TYPE", "describe({ columns }) must be a non-empty array of column names.");
    }
    const byName = new Map(allCols.map((c) => [c.name, c]));
    targetCols = opts.columns.map((name) => {
      if (typeof name !== "string") fail("E-TYPE", "describe({ columns }) entries must be strings.");
      return byName.get(name) ?? fail("E-NAME", `Frame has no column ${JSON.stringify(name)}.`, { suggestion: `Available columns: ${allCols.map((c) => c.name).join(", ")}.` });
    });
  }
  const baseFrame = isBounded ? boundFrame(frame, DEFAULT_DISCOVERY_ROWS) : frame;
  const compiled = baseFrame.sql();
  const isOrderable = (d: ChDtype): boolean => /^(int|float|decimal|bool|string|date|datetime|datetime64|uuid|ipv4|ipv6)$/.test(unwrapDtype(d).kind);
  const isNumeric = (d: ChDtype): boolean => /^(int|float|decimal)$/.test(unwrapDtype(d).kind);
  const loadFactor = Math.max(100, Math.min(top * 10, 10_000));
  const exprs: string[] = ["count() AS `_chdf_rows`"];
  targetCols.forEach((col, i) => {
    const ref = `_chdf_d.${quoteIdent(col.name)}`;
    const core = unwrapDtype(col.dtype);
    exprs.push(`countIf(isNull(${ref})) AS \`_chdf_null_${i}\``);
    if (core.kind === "float") exprs.push(`countIf(isNaN(${ref})) AS \`_chdf_nan_${i}\``);
    exprs.push(`${exactDistinct ? "uniqExact" : "uniq"}(${ref}) AS \`_chdf_dist_${i}\``);
    if (isOrderable(core)) {
      const vRef = core.kind === "float" ? `if(isNaN(${ref}), NULL, ${ref})` : ref;
      exprs.push(`minOrNull(${vRef}) AS \`_chdf_min_${i}\``, `maxOrNull(${vRef}) AS \`_chdf_max_${i}\``);
    }
    if (isNumeric(core)) exprs.push(`avgOrNull(toFloat64(${ref})) AS \`_chdf_mean_${i}\``);
    if (top > 0 && core.kind !== "opaque") exprs.push(`topK(${top}, ${loadFactor}, 'counts')(${ref}) AS \`_chdf_top_${i}\``);
  });
  const sqlText = `SELECT ${exprs.join(", ")} FROM (${compiled.sql}) AS _chdf_d`;
  return { sql: sqlText, compiled, baseFrame };
}

function buildValuesPreviewFrame(frame: Fr, column: unknown, rawOptions?: ValuesOptions): Fr {
  if (typeof column !== "string" || !column) {
    fail("E-TYPE", `values() takes a column name string, not ${typeof column}.`);
  }
  const opts = rawOptions ?? {};
  const counts = opts.counts !== false;
  const order = opts.order ?? (counts ? "count" : "value");
  const limit = opts.limit ?? 100;
  const isBounded = (opts.scan ?? "bounded") === "bounded";
  const base = isBounded ? boundFrame(frame, DEFAULT_DISCOVERY_ROWS) : frame;
  const searchOpts = {
    ...(opts.search !== undefined ? { search: opts.search } : {}),
    ...(opts.match !== undefined ? { match: opts.match } : {}),
    ...(opts.ignoreCase !== undefined ? { ignoreCase: opts.ignoreCase } : {}),
    ...(opts.dropNull !== undefined ? { dropNull: opts.dropNull } : {}),
  };
  return (counts ? base.valueCounts(column, { ...searchOpts, order }) : base.distinctValues(column, searchOpts)).limit(limit + 1);
}

// ---- Restricted Function Scope ----------------------------------------------

// Note: browser global `window` is still shadowed by binding `"window"` to chdf's pure
// `window()` WindowSpec builder below, so sandboxed code never sees the browser Window object.
const SHADOWED_GLOBALS = [
  "document",
  "fetch",
  "XMLHttpRequest",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "globalThis",
  "self",
] as const;

function buildSandboxBindings(
  db: unknown,
  conn: unknown,
  onModel?: (desc: ModelDescription) => void,
  uploadedTable?: Table | null,
): { readonly names: readonly string[]; readonly values: readonly unknown[] } {
  const createModelWrapped = onModel
    ? (...args: Parameters<typeof createModel>) => {
        const built = (createModel as (...a: unknown[]) => ReturnType<typeof createModel>)(...args);
        try {
          onModel(built.describe());
        } catch {
          // Best-effort metadata capture
        }
        return built;
      }
    : createModel;
  const entries: readonly (readonly [string, unknown])[] = [
    ["db", db],
    ["conn", conn],
    ...(uploadedTable
      ? ([
          ["uploaded", uploadedTable],
          ["uploadedFrame", toLocal(uploadedTable)],
        ] as const)
      : []),
    ["count", count],
    ["desc", desc],
    ["asc", asc],
    ["param", param],
    ["lit", lit],
    ["when", when],
    ["dictGet", dictGet],
    ["law", law],
    ["expr", expr],
    ["where", where],
    ["window", windowBuilder],
    ["t", t],
    ["ts", ts],
    ["exact", exact],
    ["qf", qf],
    ["otel", otel],
    ["macro", macro],
    ["futures", futures],
    ["analytics", analytics],
    ["genai", genai],
    ["ops", ops],
    ["toLocal", toLocal],
    ["fromCsv", fromCsv],
    ["fromTsv", fromTsv],
    ["fromJson", fromJson],
    ["fromNdjson", fromNdjson],
    ["fromRows", fromRows],
    ["fromArrow", fromArrow],
    ["toCsv", toCsv],
    ["toTsv", toTsv],
    ["toJson", toJson],
    ["toJsonSchema", toJsonSchema],
    ["toMarkdown", toMarkdown],
    ["toNdjson", toNdjson],
    ["toSerializableRows", toSerializableRows],
    ["createModel", createModelWrapped],
    ["defineModel", createModelWrapped],
    ["summarize", summarize],
    ["rollup", rollup],
    ["validateRequest", validateRequest],
    ["safeValidateRequest", safeValidateRequest],
    ["fromRequest", fromRequest],
    ["semanticOverlay", semanticOverlay],
    ["seal", seal],
    ["synthesizeMv", synthesizeMv],
    ["synthesizeBackfill", synthesizeBackfill],
    ["createSealedHandler", createSealedHandler],
    ["createMcpServer", createMcpServer],
    ["toLlmTools", toLlmTools],
    ["toAiTools", toAiTools],
    ["cols", cols],
    ["externalTable", externalTable],
    ["camelCasePlugin", camelCasePlugin],
    ["tenantRlsPlugin", tenantRlsPlugin],
    ["lineageOf", lineageOf],
    ["planDiff", planDiff],
    ["writeParquet", writeParquet],
    ["readParquet", readParquet],
    ["readParquetMetadata", readParquetMetadata],
    ["parquetToLocal", parquetToLocal],
    ["createHybridPreaggConnector", createHybridPreaggConnector],
    ["requestToSearchParams", requestToSearchParams],
    ["searchParamsToRequest", searchParamsToRequest],
    ["toOssie", toOssie],
    ["fromOssie", fromOssie],
    ["toOdcs", toOdcs],
    ["fromOdcs", fromOdcs],
    ["compileDataChecks", compileDataChecks],
    ["defineAudienceView", defineAudienceView],
    ["renderAudienceHtml", renderAudienceHtml],
    ["openIcebergTable", openIcebergTable],
    ["adaptiveExecute", adaptiveExecute],
    ["sealedQueryKey", sealedQueryKey],
    ["sealedQueryOptions", sealedQueryOptions],
    ["sealedInfiniteQueryOptions", sealedInfiniteQueryOptions],
    ["createSealedResource", createSealedResource],
    ["hashPayload", hashPayload],
    ["createReceipt", createReceipt],
    ["verifyReceipt", verifyReceipt],
    ["verifyReceiptChain", verifyReceiptChain],
    ["createReceiptLedger", createReceiptLedger],
    ["planIncrementalization", planIncrementalization],
    ["emitFelderaSql", emitFelderaSql],
    ["geo", geo],
    ["guardCoords", guardCoords],
    ["guardH3", guardH3],
    ["h3Index", h3Index],
    ["safeToH3", safeToH3],
    ["spatialJoin", spatialJoin],
    ["nearestNeighbors", nearestNeighbors],
    ["geoCrosswalk", geoCrosswalk],
    ["distanceDecay", distanceDecay],
    ["idwWeight", idwWeight],
    ["compWeighting", compWeighting],
    ["spatialAccessibility", spatialAccessibility],
    ["weightedCentroid", weightedCentroid],
    ["spatialDensity", spatialDensity],
    ["hotspotsGetisOrd", hotspotsGetisOrd],
    ["lonLatToTile", lonLatToTile],
    ["slippyTileBbox", slippyTileBbox],
    ["mvtTileQuery", mvtTileQuery],
    ["toGeoJsonGeometry", toGeoJsonGeometry],
    ["fromGeoJsonGeometry", fromGeoJsonGeometry],
    ["parseWkb", parseWkb],
    ["toWkb", toWkb],
    ["parseWkt", parseWkt],
    ["toWkt", toWkt],
    ["geoBboxFilter", geoBboxFilter],
    ["ago", ago],
    ["agoDate", agoDate],
    ["now", now],
    ["all", all],
    ["any", any],
    ["concat", concat],
    ["concatWs", concatWs],
    ["rowNumber", rowNumber],
    ["rank", rank],
    ["denseRank", denseRank],
    ["ntile", ntile],
    ["percentRank", percentRank],
    ["cumeDist", cumeDist],
    ["nthValue", nthValue],
    ["windowFunnel", windowFunnel],
    ["coalesce", coalesce],
    ["greatest", greatest],
    ["least", least],
    ["subquery", subquery],
    ["fn", fn],
    ["aggFn", aggFn],
    ["sql", sql],
    ["formatSql", formatSql],
    ["encodeCursor", encodeCursor],
    ["decodeCursor", decodeCursor],
    ["tableRef", tableRef],
    ["defineTable", defineTable],
    ["planMigration", planMigration],
    ["snapshotToDdl", snapshotToDdl],
    ["snapshotFromTables", snapshotFromTables],
    ["mapToLocalEngine", mapToLocalEngine],
    ["fromDdl", fromDdl],
    ["fromStandardSchema", fromStandardSchema],
    ["file", file],
    ["url", url],
    ["s3", s3],
    ["r2", r2],
    ["sqlite", sqlite],
    ["postgres", postgres],
    ["mysql", mysql],
    ["iceberg", iceberg],
    ["deltaLake", deltaLake],
    ["s3Tables", s3Tables],
    ["catalogTable", catalogTable],
    ["icebergS3", icebergS3],
    ["s3TablesCatalogDDL", s3TablesCatalogDDL],
    ["fileExpr", fileExpr],
    ["urlExpr", urlExpr],
    ["s3Expr", s3Expr],
    ["r2Expr", r2Expr],
    ["sqliteExpr", sqliteExpr],
    ["postgresExpr", postgresExpr],
    ["mysqlExpr", mysqlExpr],
    ["icebergExpr", icebergExpr],
    ["icebergS3Expr", icebergS3Expr],
    ["deltaLakeExpr", deltaLakeExpr],
    ["S3_VIRTUAL_COLUMNS", S3_VIRTUAL_COLUMNS],
    ["catalog", buildCatalog],
    ["canonicalize", canonicalize],
    ["planHash", planHash],
    ["loadPlan", loadPlan],
    ["rolesOf", rolesOf],
    ["build", build],
    ["wireParams", wireParams],
    ["ChdfError", ChdfError],
    ["toSource", toSource],
    ["parseSource", parseSource],
    ["help", help],
    ["guide", guide],
    ["functionDocs", functionDocs],
    ["lookupDoc", lookupDoc],
    ["searchDocs", searchDocs],
    ...SHADOWED_GLOBALS.map((g) => [g, undefined] as const),
  ];
  return {
    names: entries.map(([k]) => k),
    values: entries.map(([, v]) => v),
  };
}

function wrapDbWithExecutor(sourceDb: unknown, exec: FrameExecutor): Record<string, Record<string, FrameTable>> {
  const db = Object.create(null) as Record<string, Record<string, FrameTable>>;
  const src = sourceDb as Record<string, Record<string, FrameTable>>;
  for (const dbName of Object.keys(src)) {
    const tblMap = Object.create(null) as Record<string, FrameTable>;
    const srcTbls = src[dbName]!;
    for (const tblName of Object.keys(srcTbls)) {
      const tFrame = srcTbls[tblName]!;
      tblMap[tblName] = new FrameTable(tFrame.database, tFrame.table, tFrame.cols, exec);
    }
    db[dbName] = Object.freeze(tblMap);
  }
  return Object.freeze(db);
}

// ---- Offline evaluation (synchronous, zero network, <2 ms) ------------------

const CAPTURE_EXEC: FrameExecutor = {
  collect(frame, options) {
    return Object.freeze({
      [CAPTURE_TAG]: "collect" as const,
      frame,
      args: options === undefined ? [] : [options],
    }) as unknown as Promise<Table>;
  },
  terminal(name, frame, args) {
    const method = name as CaptureMethod;
    return Object.freeze({ [CAPTURE_TAG]: method, frame, args }) as unknown as Promise<unknown>;
  },
};

function compileFrameDetails(
  frame: Fr,
  catalogInfo: ReturnType<Catalog["info"]>,
  catalogVersion: string,
  action: SandboxAction,
  startMs: number,
  boundParams?: Readonly<Record<string, unknown>>,
  sqlOverride?: { readonly rawSql: string; readonly compiled: Compiled; readonly noMap?: boolean },
): CompileOutcome {
  const rawCompiled = frame.sql();
  const { boundFrame: boundFr, params } = applyBoundParams(frame, rawCompiled, boundParams);
  const compiled = sqlOverride ? sqlOverride.compiled : boundFr.sql();
  const rawSql = sqlOverride ? sqlOverride.rawSql : compiled.sql;

  const mapEntries = sqlOverride?.noMap
    ? []
    : compiled.map.map((e) => ({ ...e, start: e.range[0], end: e.range[1] }));
  const formatted = formatSqlWithMap(rawSql, mapEntries);
  const remapped: readonly FormattedSqlSpan[] = formatted.map.map((m) => ({
    path: m.path,
    verb: m.verb,
    range: [m.start, m.end] as const,
    start: m.start,
    end: m.end,
  }));

  const advisories = boundFr.advise();
  const info = boundFr.info();
  const outColNames = new Set(info.fields.map((f) => f.name));
  const declaredCausal = [...compiled.ledger.laws]
    .reverse()
    .map((entry) => entry.law)
    .find(
      (l): l is Extract<typeof l, { readonly kind: "causal" }> =>
        l.kind === "causal" &&
        (!l.allowLookahead || l.allowLookahead.every((c) => outColNames.has(c))) &&
        (l.recordedAsOf === undefined || outColNames.has(l.recordedAsOf)),
    );
  const causal = boundFr.checkCausal(
    declaredCausal
      ? {
          granularity: declaredCausal.granularity,
          ...(declaredCausal.allowLookahead ? { allowLookahead: declaredCausal.allowLookahead } : {}),
          ...(declaredCausal.recordedAsOf !== undefined ? { recordedAsOf: declaredCausal.recordedAsOf } : {}),
          ...(declaredCausal.vintagePolicy !== undefined ? { vintagePolicy: declaredCausal.vintagePolicy } : {}),
        }
      : undefined,
  );
  const roles = boundFr.roles();
  const planIr = boundFr.toIR();
  const irVersion = planIr.irVersion;
  const canonicalPlanJson = canonicalize(planIr as unknown as Parameters<typeof canonicalize>[0]);
  const rawCanonicalSource = toSource(planIr as unknown as Parameters<typeof toSource>[0]);
  const canonicalSource = annotateCanonicalSource(rawCanonicalSource);
  const frameSummary = formatFrameSummary(boundFr);
  const compiledSummary = formatCompiledSummary({
    sql: rawSql,
    params: compiled.params,
    unbound: compiled.unbound,
  });
  const primaryTable = extractPrimaryTable(boundFr, catalogInfo);
  const sealRes = sealFramePreview(frame as unknown as AnyFrame);

  return {
    ok: true,
    compileMs: nowMs() - startMs,
    catalogVersion,
    irVersion,
    canonicalPlanJson,
    action,
    ...(primaryTable ? { primaryTable } : {}),
    sql: formatted.sql,
    rawSql,
    map: remapped,
    compiled: compiled as unknown as CompiledQuery,
    params,
    boundParams: compiled.params as unknown as readonly BoundParam[],
    advisories,
    causal,
    roles,
    info,
    canonicalSource,
    rawCanonicalSource,
    planHash: compiled.planHash,
    frameSummary,
    compiledSummary,
    ...(sealRes.output ? { sealPreview: sealRes.output } : {}),
    ...(sealRes.error ? { sealError: sealRes.error } : {}),
  };
}

const OFFLINE_INLINE_CONN = buildConnection(
  {
    snapshotVersion: "0.5",
    catalogVersion: versionOf([]),
    serverVersion: "26.11.0.0",
    pulledAt: "2026-01-01T00:00:00Z",
    tables: [],
    dictionaries: [],
  },
  defaultCapabilities(),
  {
    kind: "mock",
    probe: async () => ({ capabilities: defaultCapabilities() }),
    execute: async () => {
      throw new Error("offline");
    },
  },
  { endpoint: "offline" },
);

/**
 * Synchronously transpile, evaluate, and compile user playground code against an
 * offline `Catalog` with zero network I/O. Terminal calls like `.values(...)`,
 * `.describe(...)`, `.head(...)`, and `.collect()` are captured and compiled to their
 * exact ClickHouse SQL for live preview while typing.
 */
export function evaluateOffline(
  code: string,
  transpile: (ts: string) => string,
  offlineCatalog: Catalog,
  boundParams?: Readonly<Record<string, unknown>>,
  uploadedTable?: Table | null,
): CompileOutcome {
  const startMs = nowMs();
  const catalogVersion = offlineCatalog.catalogVersion;
  try {
    const js = transpile(code);
    const body = prepareExecutableJs(js, { stripAwait: true });
    const wrappedDb = wrapDbWithExecutor(offlineCatalog.db, CAPTURE_EXEC);
    const offlineConnProxy = Object.freeze({
      db: wrappedDb,
      catalogVersion,
      info: () => offlineCatalog.info(),
      table: (database: string, tableName: string) => offlineCatalog.table(database, tableName),
      frame: (plan: Parameters<Catalog["frame"]>[0]) => attachFrame(offlineCatalog.frame(plan) as unknown as Fr, CAPTURE_EXEC),
      annotate: (overlays: Parameters<Catalog["annotate"]>[0]) => offlineCatalog.annotate(overlays),
      inline: (rows: readonly object[], columns?: SchemaSpec) =>
        attachFrame(
          (columns === undefined ? OFFLINE_INLINE_CONN.inline(rows) : OFFLINE_INLINE_CONN.inline(rows as never, columns)) as unknown as Fr,
          CAPTURE_EXEC,
        ),
      attach: (frame: unknown) => {
        if (!(frame instanceof Fr)) fail("E-TYPE", "attach() takes a Frame.");
        return attachFrame(frame, CAPTURE_EXEC);
      },
    });

    const capturedModels: ModelDescription[] = [];
    const { names, values } = buildSandboxBindings(
      wrappedDb,
      offlineConnProxy,
      (descObj) => {
        capturedModels.push(descObj);
      },
      uploadedTable,
    );
    const runner = new Function(...names, `"use strict";\n${body}`);
    const result: unknown = runner(...values);
    const catalogInfo = offlineCatalog.info();
    const withModels = (out: CompileOutcome): CompileOutcome =>
      capturedModels.length ? { ...out, models: capturedModels } : out;

    if (result instanceof Fr) {
      return withModels(
        compileFrameDetails(
          result,
          catalogInfo,
          catalogVersion,
          { kind: "frame", frame: result as unknown as AnyFrame },
          startMs,
          boundParams,
        ),
      );
    }

    if (isCapturedTerminal(result)) {
      const method = result[CAPTURE_TAG];
      const baseFr = result.frame;
      const args = result.args;
      const action: SandboxAction = {
        kind: "terminal",
        method,
        frame: baseFr as unknown as AnyFrame,
        args,
      };

      switch (method) {
        case "values": {
          const previewFrame = buildValuesPreviewFrame(baseFr, args[0], args[1] as ValuesOptions | undefined);
          return withModels(compileFrameDetails(previewFrame, catalogInfo, catalogVersion, action, startMs, boundParams));
        }
        case "describe": {
          const { boundFrame: boundBase } = applyBoundParams(baseFr, baseFr.sql(), boundParams);
          const { sql: descSql, compiled: descCompiled } = buildDescribePreviewSql(
            boundBase,
            args[0] as DescribeOptions<Record<string, never>> | undefined,
          );
          return withModels(
            compileFrameDetails(boundBase, catalogInfo, catalogVersion, action, startMs, undefined, {
              rawSql: descSql,
              compiled: descCompiled,
              noMap: true,
            }),
          );
        }
        case "head": {
          const n = args[0] === undefined ? 10 : Number(args[0]);
          const limited = Number.isSafeInteger(n) && n >= 0 ? baseFr.limit(n + 1) : baseFr;
          return withModels(compileFrameDetails(limited, catalogInfo, catalogVersion, action, startMs, boundParams));
        }
        case "show": {
          const n = args[0] === undefined ? 20 : Number(args[0]);
          const limited = Number.isSafeInteger(n) && n >= 0 ? baseFr.limit(n + 1) : baseFr;
          return withModels(compileFrameDetails(limited, catalogInfo, catalogVersion, action, startMs, boundParams));
        }
        case "one":
        case "maybeOne": {
          return withModels(compileFrameDetails(baseFr.limit(2), catalogInfo, catalogVersion, action, startMs, boundParams));
        }
        case "count": {
          const counted = baseFr.agg({ n: count() as never });
          return withModels(compileFrameDetails(counted, catalogInfo, catalogVersion, action, startMs, boundParams));
        }
        case "exists": {
          const { boundFrame: boundBase } = applyBoundParams(baseFr, baseFr.sql(), boundParams);
          const compiled = boundBase.sql();
          return withModels(
            compileFrameDetails(boundBase, catalogInfo, catalogVersion, action, startMs, undefined, {
              rawSql: `SELECT 1 AS \`_chdf_exists\` FROM (${compiled.sql}) AS \`_chdf_e\` LIMIT 1`,
              compiled,
              noMap: true,
            }),
          );
        }
        case "collect": {
          const opts = args[0] as { readonly maxRows?: number } | undefined;
          const target =
            opts?.maxRows !== undefined && Number.isSafeInteger(opts.maxRows) && opts.maxRows >= 0
              ? baseFr.limit(opts.maxRows + 1)
              : baseFr;
          return withModels(compileFrameDetails(target, catalogInfo, catalogVersion, action, startMs, boundParams));
        }
        case "scalar": {
          const scalarOpts = (isPlainObject(args[0]) ? args[0] : isPlainObject(args[1]) ? args[1] : undefined) as
            | { readonly strict?: unknown }
            | undefined;
          if (scalarOpts?.strict !== undefined && typeof scalarOpts.strict !== "boolean") {
            fail("E-TYPE", `scalar() strict option must be a boolean, not ${typeof scalarOpts.strict}.`);
          }
          const limit = scalarOpts?.strict === true ? 2 : 1;
          return withModels(compileFrameDetails(baseFr.limit(limit), catalogInfo, catalogVersion, action, startMs, boundParams));
        }
        case "estimate": {
          const { boundFrame: boundBase } = applyBoundParams(baseFr, baseFr.sql(), boundParams);
          const compiled = boundBase.sql();
          return withModels(
            compileFrameDetails(boundBase, catalogInfo, catalogVersion, action, startMs, undefined, {
              rawSql: `EXPLAIN ESTIMATE ${compiled.sql}`,
              compiled,
              noMap: true,
            }),
          );
        }
        case "explain": {
          const { boundFrame: boundBase } = applyBoundParams(baseFr, baseFr.sql(), boundParams);
          const compiled = boundBase.sql();
          const indexes = (args[0] as { readonly indexes?: boolean } | undefined)?.indexes === true;
          return withModels(
            compileFrameDetails(boundBase, catalogInfo, catalogVersion, action, startMs, undefined, {
              rawSql: `${indexes ? "EXPLAIN indexes = 1" : "EXPLAIN"} ${compiled.sql}`,
              compiled,
              noMap: true,
            }),
          );
        }
        case "schema": {
          const { boundFrame: boundBase } = applyBoundParams(baseFr, baseFr.sql(), boundParams);
          const compiled = boundBase.sql();
          return withModels(
            compileFrameDetails(boundBase, catalogInfo, catalogVersion, action, startMs, undefined, {
              rawSql: `DESCRIBE (${compiled.sql})`,
              compiled,
              noMap: true,
            }),
          );
        }
        default:
          return withModels(compileFrameDetails(baseFr, catalogInfo, catalogVersion, action, startMs, boundParams));
      }
    }

    if (isSealOutputLike(result)) {
      const firstQ = result.manifest.queries[0];
      return withModels({
        ok: true,
        compileMs: nowMs() - startMs,
        catalogVersion,
        irVersion: "0.5.0",
        ...(firstQ?.planHash ? { planHash: firstQ.planHash } : {}),
        action: { kind: "seal", output: result },
        sealPreview: result,
        consoleText: JSON.stringify(result.manifest, null, 2),
      });
    }

    if (isLocalFrameLike(result)) {
      const info = result.info();
      const roles = result.roles();
      const advisories = result.advise();
      const causal = result.checkCausal();
      const summary = String(result);
      try {
        const table = result.collect();
        return withModels({
          ok: true,
          compileMs: nowMs() - startMs,
          catalogVersion,
          action: { kind: "local", table },
          info,
          roles,
          advisories,
          causal,
          consoleText: formatTablePreview(table, { maxRows: Math.min(table.numRows, 25) }),
        });
      } catch (err) {
        if (err instanceof ChdfError && (err.code === "E-UNBOUND" || err.code === "E-PARAM")) {
          return withModels({
            ok: true,
            compileMs: nowMs() - startMs,
            catalogVersion,
            action: { kind: "value", value: result },
            info,
            roles,
            advisories,
            causal,
            consoleText: `${summary}\n\n// ${err.code}: ${err.message}`,
          });
        }
        throw err;
      }
    }

    if (isTableLike(result)) {
      return withModels({
        ok: true,
        compileMs: nowMs() - startMs,
        catalogVersion,
        action: { kind: "local", table: result },
        consoleText: formatTablePreview(result, { maxRows: Math.min(result.numRows, 25) }),
      });
    }

    const formattedValue =
      result === undefined
        ? ""
        : typeof result === "object" && result !== null && "text" in result && typeof (result as { text?: unknown }).text === "string"
          ? (result as { text: string }).text
          : typeof result === "object" && result !== null
            ? JSON.stringify(result, null, 2)
            : formatCell(result);

    return withModels({
      ok: true,
      compileMs: nowMs() - startMs,
      catalogVersion,
      action: { kind: "value", value: result },
      consoleText: formattedValue,
    });
  } catch (err) {
    return {
      ok: false,
      compileMs: nowMs() - startMs,
      catalogVersion,
      error: extractSandboxError(err),
    };
  }
}

// ---- Safe-mode console & URL permalinks (§12.3, L11 — ZERO eval / Function) --

/** Encode canonical Plan JSON into a URL-safe base64url permalink token (UTF-8 safe in browser & Node). */
/** Maximum decoded byte length accepted for a `#code=` TypeScript permalink (64 KiB). */
const MAX_CODE_PERMALINK_BYTES = 64 * 1024;

/** Encode TypeScript source into a URL-safe base64url `#code=` permalink token (UTF-8 safe). */
export function encodeCodePermalink(code: string): string {
  const bytes = new TextEncoder().encode(code);
  if (bytes.length > MAX_CODE_PERMALINK_BYTES) {
    fail("E-IR", `Code permalink exceeds ${MAX_CODE_PERMALINK_BYTES} bytes (${bytes.length} bytes).`);
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** Decode a URL-safe base64url `#code=` permalink token back to UTF-8 TypeScript source. */
export function decodeCodePermalink(encoded: string): string {
  const cleaned = encoded.trim();
  if (!cleaned || !/^[A-Za-z0-9_-]+$/.test(cleaned)) {
    fail("E-IR", "Invalid #code= permalink token: expected URL-safe base64url characters.");
  }
  const padded = cleaned.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (cleaned.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    fail("E-IR", "Invalid #code= permalink token: malformed base64url payload.");
  }
  if (binary.length > MAX_CODE_PERMALINK_BYTES) {
    fail("E-IR", `Code permalink exceeds ${MAX_CODE_PERMALINK_BYTES} bytes.`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function encodePermalink(planJson: string): string {
  const bytes = new TextEncoder().encode(planJson);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Decode a URL permalink token and strictly validate it with `loadPlan(..., { mode: "safe" })` (L11).
 * Never executes arbitrary code, never trusts derived fields, and rejects raw SQL / unallowlisted calls.
 */
export function decodePermalink(encoded: string): ReturnType<typeof loadPlan> {
  const cleaned = encoded.trim();
  if (!cleaned || !/^[A-Za-z0-9_-]+$/.test(cleaned)) {
    fail("E-IR", "Invalid permalink token: expected URL-safe base64url characters.");
  }
  const padded = cleaned.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (cleaned.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    fail("E-IR", "Invalid permalink token: malformed base64url encoding.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return loadPlan(text, { mode: "safe" });
}

/**
 * Parse safe-mode editor text (canonical source or canonical IR JSON) with ZERO `eval` / `Function` (§12.3, L11).
 */
export function parseSafePlanInput(input: string): ReturnType<typeof loadPlan> {
  const trimmed = input.trim();
  if (!trimmed) {
    fail("E-IR", "Safe Mode expects canonical source (starting with `chdf 0.5.0`) or canonical IR JSON.");
  }
  return trimmed.startsWith("{")
    ? loadPlan(trimmed, { mode: "safe" })
    : parseSource(trimmed, { mode: "safe" });
}

/**
 * Compile untrusted canonical source or IR JSON in Safe Mode against an offline catalog (§12.3, L11).
 * Uses strictly `parseSource`/`loadPlan` in `mode: "safe"` + `catalog.frame(plan)` — zero `eval`, zero network.
 */
export function evaluateSafeOffline(
  input: string,
  offlineCatalog: Catalog,
  boundParams?: Readonly<Record<string, unknown>>,
): CompileOutcome {
  const startMs = nowMs();
  const catalogInfo = offlineCatalog.info();
  const catalogVersion = offlineCatalog.catalogVersion;
  try {
    const plan = parseSafePlanInput(input);
    const frame = offlineCatalog.frame(plan) as unknown as Fr;
    return compileFrameDetails(
      frame,
      catalogInfo,
      catalogVersion,
      { kind: "frame", frame: frame as unknown as AnyFrame },
      startMs,
      boundParams,
    );
  } catch (err) {
    return {
      ok: false,
      compileMs: nowMs() - startMs,
      catalogVersion,
      error: extractSandboxError(err),
    };
  }
}

// ---- Live execution against a chdf Connection -------------------------------

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

function formatValueListConsole(list: ValueList): string {
  const lines: string[] = [
    `values(${JSON.stringify(list.column)}) · ${list.values.length} items · ${list.complete === true ? "complete" : list.complete === false ? "bounded/truncated" : "completeness unknown"}`,
  ];
  const shown = list.values.slice(0, 20);
  for (const item of shown) {
    const valText = formatCell(item.value);
    lines.push(item.count !== undefined ? `  ${valText} (${item.count.toString()})` : `  ${valText}`);
  }
  if (list.values.length > shown.length) {
    lines.push(`  … +${list.values.length - shown.length} more`);
  }
  return lines.join("\n");
}

function formatProfileConsole(profile: Profile): string {
  const lines: string[] = [
    `describe() · ${profile.rows.toString()} rows scanned · ${profile.columns.length} columns · ${profile.complete === true ? "complete" : "bounded"}`,
  ];
  for (const col of profile.columns) {
    const topStr = col.top
      .slice(0, 3)
      .map((tItem) => `${tItem.value ?? "NULL"}(${tItem.count ?? ""})`)
      .join(", ");
    const statsParts = [
      `nulls=${col.nulls.toString()}`,
      `distinct=${col.distinct.exact ? "" : "~"}${col.distinct.count.toString()}`,
    ];
    if (col.min !== undefined && col.max !== undefined) statsParts.push(`range=[${col.min}, ${col.max}]`);
    if (col.mean !== undefined) statsParts.push(`mean=${col.mean.toFixed(2)}`);
    if (topStr) statsParts.push(`top=[${topStr}]`);
    lines.push(`  ${col.column} (${col.typeText}): ${statsParts.join(" · ")}`);
  }
  return lines.join("\n");
}

function normalizeTableRows(table: Table, maxMaterialize = 5000): readonly Readonly<Record<string, unknown>>[] {
  const rows: Record<string, unknown>[] = [];
  let countRows = 0;
  for (const row of table.rows()) {
    rows.push(row);
    if (++countRows >= maxMaterialize) break;
  }
  return rows;
}

/**
 * Execute user playground TypeScript live against a connected `Connection`:
 * - Supports lazy `Frame` chains (auto-collected with budget guard + optional client cache)
 * - Supports terminal calls (`values()`, `describe()`, `head()`, `collect()`, `scalar()`, `estimate()`, `explain()`, `schema()`)
 * - Supports `await` + `toLocal(table)` pipelines
 * - Captures `ChdfError` (`E-BUDGET`, `E-VALUE`, `E-TYPE`, `E-NAME`, `E-LAW`, `E-SERVER`, etc.) cleanly
 */
export async function executeLiveCode(
  code: string,
  transpile: (ts: string) => string,
  liveConn: Connection,
  options?: LiveExecOptions,
): Promise<LiveRunOutcome> {
  const startMs = nowMs();
  const catalogInfo = liveConn.info();
  let lastFrame: Fr | undefined;
  let lastSql: string | undefined;

  const mergeExecOpts = (userOpts?: ExecOptions, allowCache = false): ExecOptions => {
    const base: Record<string, unknown> = { ...(userOpts ?? {}) };
    if (options?.budget && !base["budget"]) base["budget"] = options.budget;
    if (options?.signal && !base["signal"]) base["signal"] = options.signal;
    if (!allowCache && options?.onProgress && !base["onProgress"]) base["onProgress"] = options.onProgress;
    return base as ExecOptions;
  };

  const hasInlineNode = (root: PlanNode): boolean => {
    const stack: unknown[] = [root];
    const seen = new WeakSet<object>();
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
      seen.add(cur);
      if ((cur as { readonly kind?: unknown }).kind === "inline") return true;
      for (const val of Array.isArray(cur) ? cur : Object.values(cur)) {
        if (val !== null && typeof val === "object") stack.push(val);
      }
    }
    return false;
  };

  const prepareFrame = (frame: Fr): { readonly execFrame: Fr; readonly cacheActive: boolean } => {
    lastFrame = frame;
    const rawCompiled = frame.sql();
    const { boundFrame: boundFr } = applyBoundParams(frame, rawCompiled, options?.boundParams);
    let ready = boundFr;
    if (options?.useCache && !cacheOf(ready) && !hasInlineNode(ready.node)) {
      ready = ready.cached("5m");
    }
    const cacheActive = cacheOf(ready) !== undefined;
    try {
      lastSql = formatSql(ready.sql().sql);
    } catch {
      lastSql = undefined;
    }
    return { execFrame: liveConn.attach(ready as unknown as Parameters<Connection["attach"]>[0]) as unknown as Fr, cacheActive };
  };

  // Interceptor executor attached to liveConn.db so user terminal calls (.values, .describe, .head, etc.)
  // automatically receive boundParams, budget, signal, and primaryTable tracking.
  const liveProxyExec: FrameExecutor = {
    collect(frame, userOpts) {
      const { execFrame, cacheActive } = prepareFrame(frame);
      const merged = mergeExecOpts(userOpts, cacheActive) as ExecOptions & { readonly maxRows?: number };
      if (userOpts?.maxRows !== undefined) (merged as { maxRows?: number }).maxRows = userOpts.maxRows;
      return (execFrame as unknown as { collect(o?: ExecOptions & { readonly maxRows?: number }): Promise<Table> }).collect(merged);
    },
    terminal(name, frame, args) {
      const { execFrame, cacheActive } = prepareFrame(frame);
      const attached = execFrame as unknown as Record<string, (...a: unknown[]) => unknown>;
      const fnMethod = attached[name];
      if (typeof fnMethod !== "function") {
        return notYet(`Frame.${name}()`);
      }
      if (name === "values") {
        const col = args[0];
        const uOpts = (args[1] as (ValuesOptions & ExecOptions) | undefined) ?? {};
        return fnMethod.call(execFrame, col, { ...uOpts, ...mergeExecOpts(uOpts, cacheActive) });
      }
      if (name === "describe") {
        const uOpts = (args[0] as (DescribeOptions<Record<string, never>> & ExecOptions) | undefined) ?? {};
        return fnMethod.call(execFrame, { ...uOpts, ...mergeExecOpts(uOpts, cacheActive) });
      }
      if (name === "head" || name === "show") {
        const a0 = args[0];
        const uOpts = args[1] as ExecOptions | undefined;
        return fnMethod.call(execFrame, a0, mergeExecOpts(uOpts, cacheActive));
      }
      if (name === "scalar") {
        if (isPlainObject(args[0])) {
          const uOpts = args[0] as ExecOptions & { readonly strict?: boolean };
          return fnMethod.call(execFrame, mergeExecOpts(uOpts, cacheActive));
        }
        const col = args[0];
        const uOpts = args[1] as (ExecOptions & { readonly strict?: boolean }) | undefined;
        return fnMethod.call(execFrame, col, mergeExecOpts(uOpts, cacheActive));
      }
      if (name === "one" || name === "maybeOne" || name === "count" || name === "exists") {
        const uOpts = args[0] as ExecOptions | undefined;
        return fnMethod.call(execFrame, mergeExecOpts(uOpts, cacheActive));
      }
      if (name === "estimate" || name === "explain" || name === "schema") {
        const uOpts = args[0] as ExecOptions | undefined;
        return fnMethod.call(execFrame, { ...(uOpts ?? {}), ...mergeExecOpts(uOpts, false) });
      }
      return fnMethod.apply(execFrame, [...args]);
    },
  };

  try {
    const js = transpile(code);
    const body = prepareExecutableJs(js, { stripAwait: false });
    const proxiedDb = wrapDbWithExecutor(liveConn.db, liveProxyExec);
    const proxiedConn = Object.freeze({
      ...liveConn,
      db: proxiedDb,
      inline: (rows: readonly object[], columns?: SchemaSpec) =>
        attachFrame(
          (columns === undefined ? liveConn.inline(rows) : liveConn.inline(rows as never, columns)) as unknown as Fr,
          liveProxyExec,
        ),
      attach: (frame: unknown) => {
        if (!(frame instanceof Fr)) fail("E-TYPE", "attach() takes a Frame.");
        return attachFrame(frame, liveProxyExec);
      },
    });

    const { names, values } = buildSandboxBindings(proxiedDb, proxiedConn, undefined, options?.uploadedTable);
    const runner = new AsyncFunction(...names, `"use strict";\n${body}`);
    let result: unknown = await runner(...values);

    // If user returned a lazy Frame or LocalFrame, execute it via collect()
    if (result instanceof Fr) {
      const { execFrame, cacheActive } = prepareFrame(result);
      const execOpts = mergeExecOpts(undefined, cacheActive);
      result = await (execFrame as unknown as AnyFrame).collect(execOpts);
    } else if (isLocalFrameLike(result)) {
      result = result.collect();
    }

    const elapsedMs = nowMs() - startMs;
    const primaryTable = lastFrame ? extractPrimaryTable(lastFrame, catalogInfo) : undefined;
    const sealRes = lastFrame ? sealFramePreview(lastFrame as unknown as AnyFrame) : undefined;
    const codec = liveConn.capabilities?.codec;

    if (isTableLike(result)) {
      const rows = normalizeTableRows(result);
      const consoleText = formatTablePreview(result, { maxRows: Math.min(result.numRows, 25) });
      return {
        ok: true,
        kind: "table",
        elapsedMs,
        table: result,
        rows,
        columns: result.columns,
        meta: result.meta,
        stats: result.meta.stats,
        ...(codec ? { codec } : {}),
        ...(primaryTable ? { primaryTable } : {}),
        consoleText,
        ...(lastSql ? { sql: lastSql } : {}),
        ...(sealRes?.output ? { sealManifest: sealRes.output } : {}),
        ...(sealRes?.error ? { sealError: sealRes.error } : {}),
      };
    }

    if (isValueListLike(result)) {
      const hasCounts = result.values.some((item) => item.count !== undefined);
      const fieldInfo = lastFrame?.info().fields.find((f) => f.name === result.column);
      const valTypeText = fieldInfo?.typeText ?? "String";
      const valDtype = fieldInfo?.dtype ?? ({ kind: "string" } as const);
      const columns: ResultColumn[] = hasCounts
        ? [
            { name: result.column, typeText: valTypeText, dtype: valDtype },
            { name: "count", typeText: "UInt64", dtype: { kind: "int", bits: 64, signed: false } },
          ]
        : [{ name: result.column, typeText: valTypeText, dtype: valDtype }];
      const rows = result.values.map((item) =>
        hasCounts
          ? ({ [result.column]: item.value, count: item.count ?? 0n } as Readonly<Record<string, unknown>>)
          : ({ [result.column]: item.value } as Readonly<Record<string, unknown>>),
      );
      return {
        ok: true,
        kind: "values",
        elapsedMs,
        valueList: result,
        rows,
        columns,
        meta: result.meta,
        stats: result.meta.stats,
        ...(codec ? { codec } : {}),
        ...(primaryTable ? { primaryTable } : {}),
        consoleText: formatValueListConsole(result),
        ...(lastSql ? { sql: lastSql } : {}),
        ...(sealRes?.output ? { sealManifest: sealRes.output } : {}),
        ...(sealRes?.error ? { sealError: sealRes.error } : {}),
      };
    }

    if (isProfileLike(result)) {
      const columns: ResultColumn[] = [
        { name: "column", typeText: "String", dtype: { kind: "string" } },
        { name: "type", typeText: "String", dtype: { kind: "string" } },
        { name: "nulls", typeText: "UInt64", dtype: { kind: "int", bits: 64, signed: false } },
        { name: "distinct", typeText: "UInt64", dtype: { kind: "int", bits: 64, signed: false } },
        { name: "min", typeText: "Nullable(String)", dtype: { kind: "nullable", inner: { kind: "string" } } },
        { name: "max", typeText: "Nullable(String)", dtype: { kind: "nullable", inner: { kind: "string" } } },
        { name: "mean", typeText: "Nullable(Float64)", dtype: { kind: "nullable", inner: { kind: "float", bits: 64 } } },
        { name: "top", typeText: "String", dtype: { kind: "string" } },
      ];
      const rows = result.columns.map((c) => ({
        column: c.column,
        type: c.typeText,
        nulls: c.nulls,
        distinct: c.distinct.count,
        min: c.min ?? null,
        max: c.max ?? null,
        mean: c.mean ?? null,
        top: c.top
          .slice(0, 3)
          .map((tItem) => `${tItem.value ?? "NULL"} (${tItem.count ?? ""})`)
          .join(", "),
      }));
      return {
        ok: true,
        kind: "profile",
        elapsedMs,
        profile: result,
        rows,
        columns,
        meta: result.meta,
        stats: result.meta.stats,
        ...(codec ? { codec } : {}),
        ...(primaryTable ? { primaryTable } : {}),
        consoleText: formatProfileConsole(result),
        ...(lastSql ? { sql: lastSql } : {}),
      };
    }

    if (isEstimateLike(result)) {
      const columns: ResultColumn[] = [
        { name: "rows", typeText: "UInt64", dtype: { kind: "int", bits: 64, signed: false } },
        { name: "marks", typeText: "UInt64", dtype: { kind: "int", bits: 64, signed: false } },
        { name: "parts", typeText: "UInt32", dtype: { kind: "int", bits: 32, signed: false } },
        { name: "unknown", typeText: "String", dtype: { kind: "string" } },
      ];
      const rows = [{ rows: result.rows, marks: result.marks, parts: result.parts, unknown: result.unknown.join(", ") }];
      return {
        ok: true,
        kind: "estimate",
        elapsedMs,
        estimate: result,
        rows,
        columns,
        ...(primaryTable ? { primaryTable } : {}),
        consoleText: `EXPLAIN ESTIMATE: ${result.rows.toString()} rows, ${result.marks.toString()} marks, ${result.parts} parts`,
        ...(lastSql ? { sql: lastSql } : {}),
      };
    }

    if (typeof result === "string" && result.includes("\n")) {
      return {
        ok: true,
        kind: "explain",
        elapsedMs,
        text: result,
        rows: [],
        columns: [],
        ...(primaryTable ? { primaryTable } : {}),
        consoleText: result,
        ...(lastSql ? { sql: lastSql } : {}),
      };
    }

    if (
      Array.isArray(result) &&
      result.every((c) => c !== null && typeof c === "object" && "name" in c && "typeText" in c)
    ) {
      const cols = result as readonly ResultColumn[];
      return {
        ok: true,
        kind: "schema",
        elapsedMs,
        columns: [
          { name: "name", typeText: "String", dtype: { kind: "string" } },
          { name: "type", typeText: "String", dtype: { kind: "string" } },
        ],
        rows: cols.map((c) => ({ name: c.name, type: c.typeText })),
        ...(primaryTable ? { primaryTable } : {}),
        consoleText: cols.map((c) => `${c.name}: ${c.typeText}`).join("\n"),
        ...(lastSql ? { sql: lastSql } : {}),
      };
    }

    if (isSealOutputLike(result)) {
      const columns: ResultColumn[] = [
        { name: "alias", typeText: "String", dtype: { kind: "string" } },
        { name: "hash", typeText: "String", dtype: { kind: "string" } },
        { name: "planHash", typeText: "String", dtype: { kind: "string" } },
        { name: "target", typeText: "String", dtype: { kind: "string" } },
      ];
      const rows = result.manifest.queries.map((q) => ({
        alias: q.alias,
        hash: q.hash,
        planHash: q.planHash,
        target: result.manifest.target,
      }));
      return {
        ok: true,
        kind: "value",
        elapsedMs,
        rows,
        columns,
        consoleText: JSON.stringify(result.manifest, null, 2),
        sealManifest: result,
      };
    }

    // Scalar or arbitrary value
    const scalarText = formatCell(result);
    return {
      ok: true,
      kind: "scalar",
      elapsedMs,
      scalar: result,
      columns: [{ name: "value", typeText: typeof result === "bigint" ? "Int64" : typeof result === "number" ? "Float64" : "String", dtype: { kind: "opaque", text: "Any" } }],
      rows: [{ value: result }],
      ...(primaryTable ? { primaryTable } : {}),
      consoleText: scalarText,
      ...(lastSql ? { sql: lastSql } : {}),
    };
  } catch (err) {
    const elapsedMs = nowMs() - startMs;
    const error = extractSandboxError(err);
    const primaryTable = lastFrame ? extractPrimaryTable(lastFrame, catalogInfo) : undefined;
    const consoleText = error.suggestion
      ? `${error.code}: ${error.message}\n  Fix: ${error.suggestion}`
      : `${error.code}: ${error.message}`;
    return {
      ok: false,
      kind: "error",
      elapsedMs,
      rows: [],
      columns: [],
      ...(error.estimate ? { estimate: error.estimate } : {}),
      ...(primaryTable ? { primaryTable } : {}),
      consoleText,
      ...(lastSql ? { sql: lastSql } : {}),
      error,
    };
  }
}

/**
 * Execute validated Safe Mode input (canonical source or IR JSON) live against a `Connection`
 * with ZERO `eval` / `Function` (§12.3, L11). Only called on explicit user Run action.
 */
export async function executeSafeLive(
  input: string,
  liveConn: Connection,
  options?: LiveExecOptions,
): Promise<LiveRunOutcome> {
  const startMs = nowMs();
  const catalogInfo = liveConn.info();
  let lastFrame: Fr | undefined;
  let lastSql: string | undefined;
  try {
    const plan = parseSafePlanInput(input);
    const frame = liveConn.frame(plan) as unknown as Fr;
    lastFrame = frame;
    const rawCompiled = frame.sql();
    const { boundFrame: boundFr } = applyBoundParams(frame, rawCompiled, options?.boundParams);
    let ready = boundFr;
    if (options?.useCache && !cacheOf(ready)) ready = ready.cached("5m");
    const cacheActive = cacheOf(ready) !== undefined;
    try {
      lastSql = formatSql(ready.sql().sql);
    } catch {
      lastSql = undefined;
    }
    const execFrame = liveConn.attach(ready as unknown as Parameters<Connection["attach"]>[0]) as unknown as AnyFrame;
    const execOpts: ExecOptions = {
      ...(options?.budget ? { budget: options.budget } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(!cacheActive && options?.onProgress ? { onProgress: options.onProgress } : {}),
    };
    const table = (await execFrame.collect(execOpts)) as unknown as Table;
    const elapsedMs = nowMs() - startMs;
    const primaryTable = extractPrimaryTable(frame, catalogInfo);
    const sealRes = sealFramePreview(frame as unknown as AnyFrame);
    const codec = liveConn.capabilities?.codec;
    return {
      ok: true,
      kind: "table",
      elapsedMs,
      table,
      rows: normalizeTableRows(table),
      columns: table.columns,
      meta: table.meta,
      stats: table.meta.stats,
      ...(codec ? { codec } : {}),
      ...(primaryTable ? { primaryTable } : {}),
      consoleText: formatTablePreview(table, { maxRows: Math.min(table.numRows, 25) }),
      ...(lastSql ? { sql: lastSql } : {}),
      ...(sealRes?.output ? { sealManifest: sealRes.output } : {}),
      ...(sealRes?.error ? { sealError: sealRes.error } : {}),
    };
  } catch (err) {
    const elapsedMs = nowMs() - startMs;
    const error = extractSandboxError(err);
    const primaryTable = lastFrame ? extractPrimaryTable(lastFrame, catalogInfo) : undefined;
    const consoleText = error.suggestion
      ? `${error.code}: ${error.message}\n  Fix: ${error.suggestion}`
      : `${error.code}: ${error.message}`;
    return {
      ok: false,
      kind: "error",
      elapsedMs,
      rows: [],
      columns: [],
      ...(error.estimate ? { estimate: error.estimate } : {}),
      ...(primaryTable ? { primaryTable } : {}),
      consoleText,
      ...(lastSql ? { sql: lastSql } : {}),
      error,
    };
  }
}

// ---- Browser DevTools Console REPL (lazy live connection, 0 B boot I/O) -----

export interface DevToolsContext {
  readonly getLiveConnection: () => Promise<Connection>;
  readonly getLastTable: () => Table | null;
  readonly getLastSql: () => string | null;
  readonly getLastPlan: () => unknown;
  readonly getCode: () => string;
}

/**
 * Build an interactive `chdf` namespace + top-level globals for the browser DevTools Console.
 * Offline methods (`sql()`, `toIR()`, `advise()`, `checkCausal()`, `createModel()`, `help()`)
 * run synchronously with zero network I/O; live terminals (`head()`, `collect()`, `show()`,
 * `values()`, `describe()`, `estimate()`, `conn.doctor()`) connect lazily on demand.
 */
export function createDevToolsRepl(
  offlineCatalog: Catalog,
  ctx: DevToolsContext,
): Readonly<Record<string, unknown>> {
  const lazyExec: FrameExecutor = {
    collect(frame, options) {
      return ctx
        .getLiveConnection()
        .then((live) =>
          (live.attach(frame as never) as unknown as { collect(o?: unknown): Promise<Table> }).collect(
            options,
          ),
        );
    },
    terminal(name, frame, args) {
      if (name === "stream") {
        return {
          async *[Symbol.asyncIterator]() {
            const live = await ctx.getLiveConnection();
            const attached = live.attach(frame as never) as unknown as {
              stream(...a: unknown[]): AsyncIterable<Table>;
            };
            for await (const batch of attached.stream(...args)) {
              yield batch;
            }
          },
        };
      }
      return ctx.getLiveConnection().then((live) => {
        const attached = live.attach(frame as never) as unknown as Record<
          string,
          (...a: unknown[]) => unknown
        >;
        return attached[name]!(...args);
      });
    },
  };

  const lazyDb = wrapDbWithExecutor(offlineCatalog.db, lazyExec);
  const lazyConn = Object.freeze({
    db: lazyDb,
    catalogVersion: offlineCatalog.catalogVersion,
    info: () => offlineCatalog.info(),
    table: (database: string, table: string) => offlineCatalog.table(database, table),
    frame: (plan: Parameters<Catalog["frame"]>[0]) =>
      attachFrame(offlineCatalog.frame(plan) as unknown as Fr, lazyExec) as unknown as AnyFrame,
    annotate: (roles: Parameters<Catalog["annotate"]>[0]) => offlineCatalog.annotate(roles),
    attach: (frame: AnyFrame) => attachFrame(frame as unknown as Fr, lazyExec) as unknown as AnyFrame,
    doctor: () => ctx.getLiveConnection().then((live) => live.doctor()),
    query: (q: Parameters<Connection["query"]>[0]) => ctx.getLiveConnection().then((live) => live.query(q)),
    inline: (rows: readonly object[], schema?: SchemaSpec) =>
      ctx.getLiveConnection().then((live) => (schema === undefined ? live.inline(rows) : live.inline(rows as never, schema))),
    view: (name: string, params?: Record<string, unknown>) =>
      ctx.getLiveConnection().then((live) => live.view(name, params as never)),
  });

  const api: Record<string, unknown> = {
    db: lazyDb,
    conn: lazyConn,
    t,
    param,
    count,
    desc,
    asc,
    lit,
    ago,
    agoDate,
    now,
    all,
    any,
    concat,
    concatWs,
    when,
    dictGet,
    law,
    expr,
    where,
    window: windowBuilder,
    rowNumber,
    rank,
    denseRank,
    ntile,
    percentRank,
    cumeDist,
    nthValue,
    windowFunnel,
    coalesce,
    greatest,
    least,
    subquery,
    fn,
    aggFn,
    sql,
    formatSql,
    encodeCursor,
    decodeCursor,
    tableRef,
    defineTable,
    planMigration,
    snapshotToDdl,
    snapshotFromTables,
    mapToLocalEngine,
    fromDdl,
    fromStandardSchema,
    file,
    url,
    s3,
    r2,
    sqlite,
    postgres,
    mysql,
    iceberg,
    deltaLake,
    s3Tables,
    catalogTable,
    icebergS3,
    s3TablesCatalogDDL,
    fileExpr,
    urlExpr,
    s3Expr,
    r2Expr,
    sqliteExpr,
    postgresExpr,
    mysqlExpr,
    icebergExpr,
    icebergS3Expr,
    deltaLakeExpr,
    S3_VIRTUAL_COLUMNS,
    catalog: buildCatalog,
    canonicalize,
    planHash,
    loadPlan,
    rolesOf,
    build,
    wireParams,
    ChdfError,
    ts,
    exact,
    qf,
    otel,
    macro,
    futures,
    analytics,
    genai,
    ops,
    toLocal,
    fromCsv,
    fromTsv,
    fromJson,
    fromNdjson,
    fromRows,
    fromArrow,
    toCsv,
    toTsv,
    toJson,
    toJsonSchema,
    toMarkdown,
    toNdjson,
    toSerializableRows,
    createModel,
    defineModel: createModel,
    summarize,
    rollup,
    validateRequest,
    safeValidateRequest,
    fromRequest,
    semanticOverlay,
    toSource,
    parseSource,
    seal,
    synthesizeMv,
    synthesizeBackfill,
    createSealedHandler,
    createMcpServer,
    toLlmTools,
    toAiTools,
    cols,
    externalTable,
    camelCasePlugin,
    tenantRlsPlugin,
    lineageOf,
    planDiff,
    writeParquet,
    readParquet,
    readParquetMetadata,
    parquetToLocal,
    createHybridPreaggConnector,
    requestToSearchParams,
    searchParamsToRequest,
    toOssie,
    fromOssie,
    toOdcs,
    fromOdcs,
    compileDataChecks,
    defineAudienceView,
    renderAudienceHtml,
    openIcebergTable,
    adaptiveExecute,
    sealedQueryKey,
    sealedQueryOptions,
    sealedInfiniteQueryOptions,
    createSealedResource,
    hashPayload,
    createReceipt,
    verifyReceipt,
    verifyReceiptChain,
    createReceiptLedger,
    planIncrementalization,
    emitFelderaSql,
    geo,
    guardCoords,
    guardH3,
    h3Index,
    safeToH3,
    spatialJoin,
    nearestNeighbors,
    geoCrosswalk,
    distanceDecay,
    idwWeight,
    compWeighting,
    spatialAccessibility,
    weightedCentroid,
    spatialDensity,
    hotspotsGetisOrd,
    lonLatToTile,
    slippyTileBbox,
    mvtTileQuery,
    toGeoJsonGeometry,
    fromGeoJsonGeometry,
    parseWkb,
    toWkb,
    parseWkt,
    toWkt,
    geoBboxFilter,
    help,
    guide,
    functionDocs,
    lookupDoc,
    searchDocs,
  };

  Object.defineProperties(api, {
    lastTable: { enumerable: true, get: () => ctx.getLastTable() },
    lastSql: { enumerable: true, get: () => ctx.getLastSql() },
    lastPlan: { enumerable: true, get: () => ctx.getLastPlan() },
    code: { enumerable: true, get: () => ctx.getCode() },
  });

  return Object.freeze(api);
}
