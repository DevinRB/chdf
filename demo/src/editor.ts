// Monaco TypeScript editor integration for the chdf interactive playground:
// - Relative worker URLs (works at `/`, `/chdf/`, and `standalone.html` via existing shim)
// - Full chdf + Playground catalog IntelliSense via EXTRA_LIBS + ambient env.d.ts
// - Custom human-legible QuickInfo hover provider using cleanTsHoverText()
// - Fast synchronous TS stripper + async Monaco TS worker emit transpiler
// - Understated paper/ink light & dark themes

import * as monaco from "monaco-editor";
import "../../src/guide-packs.ts";
import { lookupDoc } from "../../src/guide.ts";
import { pickGuideDoc as pickSharedGuideDoc } from "../../src/hover-format.ts";
import { cleanTsHoverText, simplifyTypeSignature } from "./format.ts";
import { EXTRA_LIBS } from "./generated-libs.ts";

// ---- Monaco worker environment ----------------------------------------------

interface StandaloneWorkersGlobal {
  readonly editor?: string;
  readonly ts?: string;
}

const g = globalThis as {
  MonacoEnvironment?: monaco.Environment;
  __CHDF_STANDALONE_WORKERS__?: StandaloneWorkersGlobal;
};

function ensureMonacoEnvironment(): void {
  if (g.MonacoEnvironment) return;

  if (typeof window !== "undefined" && window.location.protocol === "file:" && g.__CHDF_STANDALONE_WORKERS__) {
    const workers = g.__CHDF_STANDALONE_WORKERS__;
    g.MonacoEnvironment = {
      getWorker(_id: string, label: string): Worker {
        const src = label === "typescript" || label === "javascript" ? workers.ts ?? "" : workers.editor ?? "";
        return new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
      },
    };
    return;
  }

  g.MonacoEnvironment = {
    getWorkerUrl(_id: string, label: string): string {
      const rel = label === "typescript" || label === "javascript" ? "./assets/ts.worker.js" : "./assets/editor.worker.js";
      return new URL(rel, window.location.href).href;
    },
  };
}

// ---- Ambient sandbox globals (matches demo/src/sandbox.ts 1:1) --------------

export const SANDBOX_ENV_DTS = `import type {
  Connection,
  TypeSpecs,
  ParamBuilder,
  FnNamespace,
  AggFnNamespace,
  count as _count,
  decodeCursor as _decodeCursor,
  desc as _desc,
  asc as _asc,
  encodeCursor as _encodeCursor,
  formatSql as _formatSql,
  lit as _lit,
  ago as _ago,
  agoDate as _agoDate,
  now as _now,
  all as _all,
  any as _any,
  concat as _concat,
  concatWs as _concatWs,
  when as _when,
  dictGet as _dictGet,
  law as _law,
  expr as _expr,
  where as _where,
  window as _window,
  rowNumber as _rowNumber,
  rank as _rank,
  denseRank as _denseRank,
  ntile as _ntile,
  percentRank as _percentRank,
  cumeDist as _cumeDist,
  nthValue as _nthValue,
  windowFunnel as _windowFunnel,
  coalesce as _coalesce,
  greatest as _greatest,
  least as _least,
  subquery as _subquery,
  sql as _sql,
  tableRef as _tableRef,
  catalog as _catalog,
  canonicalize as _canonicalize,
  planHash as _planHash,
  loadPlan as _loadPlan,
  rolesOf as _rolesOf,
  build as _build,
  wireParams as _wireParams,
  ChdfError as _ChdfError,
  ts as _ts,
  exact as _exact,
  toLocal as _toLocal,
  createModel as _createModel,
  summarize as _summarize,
  rollup as _rollup,
  validateRequest as _validateRequest,
  safeValidateRequest as _safeValidateRequest,
  fromRequest as _fromRequest,
  geo as _geo,
  semanticOverlay as _semanticOverlay,
  toSource as _toSource,
  parseSource as _parseSource,
  cols as _cols,
  externalTable as _externalTable,
  camelCasePlugin as _camelCasePlugin,
  tenantRlsPlugin as _tenantRlsPlugin,
} from "chdf";
import type {
  compWeighting as _compWeighting,
  distanceDecay as _distanceDecay,
  fromGeoJsonGeometry as _fromGeoJsonGeometry,
  geoBboxFilter as _geoBboxFilter,
  geoCrosswalk as _geoCrosswalk,
  guardCoords as _guardCoords,
  guardH3 as _guardH3,
  h3Index as _h3Index,
  hotspotsGetisOrd as _hotspotsGetisOrd,
  idwWeight as _idwWeight,
  lonLatToTile as _lonLatToTile,
  mvtTileQuery as _mvtTileQuery,
  nearestNeighbors as _nearestNeighbors,
  parseWkb as _parseWkb,
  parseWkt as _parseWkt,
  safeToH3 as _safeToH3,
  slippyTileBbox as _slippyTileBbox,
  spatialAccessibility as _spatialAccessibility,
  spatialDensity as _spatialDensity,
  spatialJoin as _spatialJoin,
  toGeoJsonGeometry as _toGeoJsonGeometry,
  toWkb as _toWkb,
  toWkt as _toWkt,
  weightedCentroid as _weightedCentroid,
} from "chdf/geo";
import type {
  defineTable as _defineTable,
  mapToLocalEngine as _mapToLocalEngine,
  planMigration as _planMigration,
  snapshotFromTables as _snapshotFromTables,
  snapshotToDdl as _snapshotToDdl,
} from "chdf/ddl";
import type {
  createMcpServer as _createMcpServer,
  toAiTools as _toAiTools,
  toLlmTools as _toLlmTools,
} from "chdf/mcp";
import type {
  parquetToLocal as _parquetToLocal,
  readParquet as _readParquet,
  readParquetMetadata as _readParquetMetadata,
  writeParquet as _writeParquet,
} from "chdf/parquet";
import type {
  createHybridPreaggConnector as _createHybridPreaggConnector,
  requestToSearchParams as _requestToSearchParams,
  searchParamsToRequest as _searchParamsToRequest,
} from "chdf/mosaic";
import type {
  fromOssie as _fromOssie,
  toOssie as _toOssie,
} from "chdf/ossie";
import type {
  compileDataChecks as _compileDataChecks,
  fromOdcs as _fromOdcs,
  toOdcs as _toOdcs,
} from "chdf/contracts-odcs";
import type {
  defineAudienceView as _defineAudienceView,
  renderAudienceHtml as _renderAudienceHtml,
} from "chdf/audience";
import type {
  adaptiveExecute as _adaptiveExecute,
  openIcebergTable as _openIcebergTable,
} from "chdf/lake";
import type {
  createSealedResource as _createSealedResource,
  sealedInfiniteQueryOptions as _sealedInfiniteQueryOptions,
  sealedQueryKey as _sealedQueryKey,
  sealedQueryOptions as _sealedQueryOptions,
} from "chdf/react";
import type {
  createReceipt as _createReceipt,
  createReceiptLedger as _createReceiptLedger,
  hashPayload as _hashPayload,
  verifyReceipt as _verifyReceipt,
  verifyReceiptChain as _verifyReceiptChain,
} from "chdf/receipt";
import type {
  emitFelderaSql as _emitFelderaSql,
  lineageOf as _lineageOf,
  planDiff as _planDiff,
  planIncrementalization as _planIncrementalization,
  seal as _seal,
  synthesizeBackfill as _synthesizeBackfill,
  synthesizeMv as _synthesizeMv,
} from "chdf/seal";
import type { createSealedHandler as _createSealedHandler } from "chdf/sealed";
import type {
  functionDocs as _functionDocs,
  guide as _guide,
  help as _help,
  lookupDoc as _lookupDoc,
  searchDocs as _searchDocs,
} from "chdf/guide";
import type {
  fromArrow as _fromArrow,
  fromCsv as _fromCsv,
  fromJson as _fromJson,
  fromNdjson as _fromNdjson,
  fromRows as _fromRows,
  fromTsv as _fromTsv,
  toCsv as _toCsv,
  toJson as _toJson,
  toJsonSchema as _toJsonSchema,
  toMarkdown as _toMarkdown,
  toNdjson as _toNdjson,
  toSerializableRows as _toSerializableRows,
  toTsv as _toTsv,
} from "chdf/io";
import type { qf as _qf } from "chdf/packs/qf";
import type { otel as _otel } from "chdf/packs/otel";
import type { macro as _macro } from "chdf/packs/macro";
import type { futures as _futures } from "chdf/packs/futures";
import type { analytics as _analytics } from "chdf/packs/analytics";
import type { genai as _genai } from "chdf/packs/genai";
import type { ops as _ops } from "chdf/packs/ops";
import type {
  catalogTable as _catalogTable,
  deltaLake as _deltaLake,
  deltaLakeExpr as _deltaLakeExpr,
  file as _file,
  fileExpr as _fileExpr,
  fromDdl as _fromDdl,
  fromStandardSchema as _fromStandardSchema,
  iceberg as _iceberg,
  icebergExpr as _icebergExpr,
  icebergS3 as _icebergS3,
  icebergS3Expr as _icebergS3Expr,
  mysql as _mysql,
  mysqlExpr as _mysqlExpr,
  postgres as _postgres,
  postgresExpr as _postgresExpr,
  r2 as _r2,
  r2Expr as _r2Expr,
  s3 as _s3,
  s3Expr as _s3Expr,
  s3Tables as _s3Tables,
  s3TablesCatalogDDL as _s3TablesCatalogDDL,
  S3_VIRTUAL_COLUMNS as _S3_VIRTUAL_COLUMNS,
  sqlite as _sqlite,
  sqliteExpr as _sqliteExpr,
  url as _url,
  urlExpr as _urlExpr,
} from "chdf/sources";
import type { Playground } from "./playground.catalog";

declare global {
  /** Connected or offline playground Connection over the curated ClickHouse Playground catalog. */
  const conn: Connection<Playground>;
  /** Frozen table namespace: \`db.default.uk_price_paid\`, \`db.default.github_events\`, \`db.default.stock\`, \`db.default.hackernews\`, \`db.default.hackernews_history\`. */
  const db: Connection<Playground>["db"];
  /** ClickHouse type descriptors (\`t.String\`, \`t.DateTime("UTC")\`, \`t.Decimal(9, 3)\`, ...). */
  const t: TypeSpecs;
  /** Typed query parameter builder (\`param("repo", t.String)\`, \`param.optional(...)\`). */
  const param: ParamBuilder;
  const count: typeof _count;
  const desc: typeof _desc;
  const asc: typeof _asc;
  const lit: typeof _lit;
  const ago: typeof _ago;
  /** Relative civil calendar date offset (\`agoDate("7d")\`, \`agoDate("30d", { tz: "America/New_York" })\`). */
  const agoDate: typeof _agoDate;
  const now: typeof _now;
  /** Conjunction (\`AND\`) of two or more boolean expressions. */
  const all: typeof _all;
  /** Disjunction (\`OR\`) of two or more boolean expressions. */
  const any: typeof _any;
  /** Concatenate two or more string expressions or literals. */
  const concat: typeof _concat;
  /** Concatenate string expressions or literals with a separator (\`concatWs("-", a, b)\`). */
  const concatWs: typeof _concatWs;
  const when: typeof _when;
  const dictGet: typeof _dictGet;
  /** Declarative frame laws (\`law.unique(...)\`, \`law.notNull(...)\`, \`law.between(...)\`, \`law.matches(...)\`, \`law.causal()\`) checked via \`.expect(...)\`. */
  const law: typeof _law;
  const expr: typeof _expr;
  const where: typeof _where;
  /** Build a frozen reusable window specification (\`window({ by, orderBy })\` or \`window({ on, window, by })\`) for \`.over()\`, \`.cum()\`, \`.roll()\`, and bound ranking helpers. */
  const window: typeof _window;
  const rowNumber: typeof _rowNumber;
  const rank: typeof _rank;
  const denseRank: typeof _denseRank;
  const ntile: typeof _ntile;
  const percentRank: typeof _percentRank;
  const cumeDist: typeof _cumeDist;
  const nthValue: typeof _nthValue;
  /** Ordered time-window conversion funnel aggregate (\`windowFunnel(window, ts, cond1, cond2, ...)\`). */
  const windowFunnel: typeof _windowFunnel;
  /** First non-NULL value across two or more expressions or literals. */
  const coalesce: typeof _coalesce;
  /** Maximum across two or more ordered expressions or literals. */
  const greatest: typeof _greatest;
  /** Minimum across two or more ordered expressions or literals. */
  const least: typeof _least;
  /** Embed an uncorrelated single-column scalar subquery proved to return at most one row (\`NULL\` if empty). */
  const subquery: typeof _subquery;
  const fn: FnNamespace;
  const aggFn: AggFnNamespace;
  const sql: typeof _sql;
  /** Pretty-print compiled ClickHouse SQL with clause indentation and optional inline bound parameters. */
  const formatSql: typeof _formatSql;
  /** Encode a keyset pagination cursor map into a lossless URL-safe base64url token for \`.after(cursor)\`. */
  const encodeCursor: typeof _encodeCursor;
  /** Decode a base64url keyset pagination cursor token back to lossless scalar values. */
  const decodeCursor: typeof _decodeCursor;
  const tableRef: typeof _tableRef;
  /** Declare a ClickHouse MergeTree table schema as code with typed \`.toDDL()\` and queryable \`Frame\` support (\`chdf/ddl\`). */
  const defineTable: typeof _defineTable;
  /** Compute an L8-quoted ClickHouse migration plan between two \`CatalogSnapshot\`s or \`DefinedTable[]\` arrays (\`chdf/ddl\`). */
  const planMigration: typeof _planMigration;
  /** Emit \`CREATE DATABASE\` / \`CREATE TABLE\` DDL from a \`CatalogSnapshot\` with optional local engine mapping (\`chdf/ddl\`). */
  const snapshotToDdl: typeof _snapshotToDdl;
  /** Assemble an offline \`CatalogSnapshot\` from \`DefinedTable[]\` schema-as-code definitions (\`chdf/ddl\`). */
  const snapshotFromTables: typeof _snapshotFromTables;
  /** Map ClickHouse Cloud / replicated / distributed engines (\`Shared*\`, \`Replicated*\`, \`Distributed\`) to local equivalents (\`chdf/ddl\`). */
  const mapToLocalEngine: typeof _mapToLocalEngine;
  /** Parse ClickHouse \`CREATE TABLE\` / \`CREATE DICTIONARY\` DDL offline into a \`CatalogSnapshot\` (\`chdf/sources\`). */
  const fromDdl: typeof _fromDdl;
  /** Hydrate a typed \`Frame\` from a Standard Schema / JSON Schema / Zod / Valibot object schema (\`chdf/sources\`). */
  const fromStandardSchema: typeof _fromStandardSchema;
  /** Typed local file source builder (\`file("trades.parquet", { columns })\`). */
  const file: typeof _file;
  /** Typed HTTP/HTTPS URL source builder (\`url("https://.../data.parquet", { columns })\`). */
  const url: typeof _url;
  /** Typed Amazon S3 (and S3-compatible) object-storage source builder (\`s3()\`). */
  const s3: typeof _s3;
  /** Typed Cloudflare R2 object-storage source builder (compiles to ClickHouse \`s3()\`). */
  const r2: typeof _r2;
  /** Typed local SQLite table source builder (\`sqlite("app.db", "users")\`). */
  const sqlite: typeof _sqlite;
  /** Typed federated PostgreSQL table source builder (\`postgres({ namedCollection, table })\`). */
  const postgres: typeof _postgres;
  /** Typed federated MySQL table source builder (\`mysql({ namedCollection, table })\`). */
  const mysql: typeof _mysql;
  /** Typed Apache Iceberg table source builder (\`iceberg()\`). */
  const iceberg: typeof _iceberg;
  /** Typed Delta Lake table source builder (\`deltaLake()\`). */
  const deltaLake: typeof _deltaLake;
  /** Typed Amazon S3 Tables (\`DataLakeCatalog\`) source builder preserving backticked \`namespace.table\`. */
  const s3Tables: typeof _s3Tables;
  /** Generalized catalog table reference for AWS Glue, Iceberg REST, and Cloudflare R2 Data Catalog. */
  const catalogTable: typeof _catalogTable;
  /** Typed direct Apache Iceberg on S3 source builder with partition pruning and time travel. */
  const icebergS3: typeof _icebergS3;
  /** Generate ClickHouse \`CREATE DATABASE ... ENGINE = DataLakeCatalog\` DDL for Amazon S3 Tables. */
  const s3TablesCatalogDDL: typeof _s3TablesCatalogDDL;
  const fileExpr: typeof _fileExpr;
  const urlExpr: typeof _urlExpr;
  const s3Expr: typeof _s3Expr;
  const r2Expr: typeof _r2Expr;
  const sqliteExpr: typeof _sqliteExpr;
  const postgresExpr: typeof _postgresExpr;
  const mysqlExpr: typeof _mysqlExpr;
  const icebergExpr: typeof _icebergExpr;
  const icebergS3Expr: typeof _icebergS3Expr;
  const deltaLakeExpr: typeof _deltaLakeExpr;
  const S3_VIRTUAL_COLUMNS: typeof _S3_VIRTUAL_COLUMNS;
  const catalog: typeof _catalog;
  /** Canonical UTF-8 JSON serializer for a chdf Plan (\`toIR()\`). */
  const canonicalize: typeof _canonicalize;
  /** Deterministic 128-bit Merkle fingerprint of a canonical chdf Plan. */
  const planHash: typeof _planHash;
  /** Validate untrusted JSON into a branded chdf Plan (\`{ mode: "safe" }\`). */
  const loadPlan: typeof _loadPlan;
  const rolesOf: typeof _rolesOf;
  /** Low-level plan and expression AST constructors (\`build.planOf\`, \`build.exprOf\`, \`build.frame\`, ...). */
  const build: typeof _build;
  /** Extract ClickHouse wire parameter values from a compiled query. */
  const wireParams: typeof _wireParams;
  /** Structured chdf compile/runtime error with error code, suggestion, and offending plan location. */
  const ChdfError: typeof _ChdfError;
  type ChdfError = _ChdfError;
  /** Time-series helpers (\`ts.rollingStats\`, \`ts.ohlcv\`, \`ts.returns\`, \`ts.zscore\`, \`ts.vwap\`, \`ts.lagFeatures\`). */
  const ts: typeof _ts;
  /** Overflow-free exact Int256 statistics (\`exact.std\`, \`exact.var\`, \`exact.cov\`, \`exact.wavg\`). */
  const exact: typeof _exact;
  /** Quantitative finance, fixed-income, credit & portfolio analytics pack (\`qf.realizedVol\`, \`qf.bsGreeks\`, \`qf.bondMetrics\`, \`qf.bondYtm\`, \`qf.creditTriangle\`, \`qf.mertonCredit\`, \`qf.volTargetWeights\`, \`qf.sharpe\`). */
  const qf: typeof _qf;
  /** OpenTelemetry traces, logs, and metrics analytics pack (\`otel.redMetrics\`, \`otel.sloSummary\`, \`otel.apdex\`, \`otel.serviceDependencies\`, \`otel.traceSummary\`, \`otel.logSummary\`, \`otel.correlateLogs\`). */
  const otel: typeof _otel;
  /** Macro-fundamentals, regimes & debt-cycles pack (\`macro.vintageAsOf\`, \`macro.macroQuadrant\`, \`macro.debtDynamics\`, \`macro.debtServiceRatio\`, \`macro.maturityWall\`, \`macro.fedFundsImpliedMove\`, \`macro.fxCarry\`). */
  const macro: typeof _macro;
  /** Multi-expiry futures curves, commodity spreads & CME rates/Treasury basis pack (\`futures.rollYield\`, \`futures.continuousReturns\`, \`futures.crackSpread\`, \`futures.soybeanCrush\`, \`futures.sofrFutures\`, \`futures.cheapestToDeliver\`, \`futures.cotIndex\`). */
  const futures: typeof _futures;
  /** Product, web & event analytics pack (\`analytics.eventRoles\`, \`analytics.funnel\`, \`analytics.retention\`, \`analytics.sessionize\`, \`analytics.dauMau\`, \`analytics.attribution\`, \`analytics.abTest\`). */
  const analytics: typeof _analytics;
  /** OpenTelemetry GenAI / LLM telemetry analytics pack (\`genai.genaiRoles\`, \`genai.withGenAiAttrs\`, \`genai.tokenUsage\`, \`genai.costAttribution\`, \`genai.latencyMetrics\`, \`genai.evalSummary\`, \`genai.agentTraceTree\`). */
  const genai: typeof _genai;
  /** ClickHouse system.* operational diagnostics pack (\`ops.queryLogSummary\`, \`ops.slowQueries\`, \`ops.fullScanQueries\`, \`ops.partHealth\`, \`ops.columnCompression\`, \`ops.stuckMutations\`, \`ops.activeMerges\`). */
  const ops: typeof _ops;
  /** Zero-network local execution over a fetched Table. */
  const toLocal: typeof _toLocal;
  /** Parse RFC-4180 CSV text into an immutable Table for \`toLocal()\` (0 B network). */
  const fromCsv: typeof _fromCsv;
  /** Parse TSV text into an immutable Table for \`toLocal()\`. */
  const fromTsv: typeof _fromTsv;
  /** Parse a JSON array of objects into an immutable Table for \`toLocal()\`. */
  const fromJson: typeof _fromJson;
  /** Parse newline-delimited JSON (NDJSON) into an immutable Table for \`toLocal()\`. */
  const fromNdjson: typeof _fromNdjson;
  /** Build an immutable Table directly from JS row objects with inferred or explicit schema. */
  const fromRows: typeof _fromRows;
  /** Decode an Apache Arrow IPC stream (\`ArrowStream\`) into an immutable Table. */
  const fromArrow: typeof _fromArrow;
  /** Serialize an immutable Table to RFC-4180 CSV text without precision loss. */
  const toCsv: typeof _toCsv;
  /** Serialize an immutable Table to TSV text without precision loss. */
  const toTsv: typeof _toTsv;
  /** Serialize an immutable Table to a JSON array string without precision loss. */
  const toJson: typeof _toJson;
  /** Generate deterministic JSON Schema (\`parameters\` and \`row\`) from a compiled or sealed query descriptor. */
  const toJsonSchema: typeof _toJsonSchema;
  /** Format an immutable Table as a GitHub-Flavored Markdown table. */
  const toMarkdown: typeof _toMarkdown;
  /** Serialize an immutable Table to newline-delimited JSON (NDJSON). */
  const toNdjson: typeof _toNdjson;
  /** Convert an immutable Table into JSON-serializable plain row objects without precision loss. */
  const toSerializableRows: typeof _toSerializableRows;
  /** Define or extend a reusable semantic model with governed measures, derived dimensions, and m:1 relations (infers semantic catalog types from inline overlays). */
  const createModel: typeof _createModel;
  /** Alias for \`createModel\`: define or extend a reusable semantic model with governed measures, dimensions, and relations. */
  const defineModel: typeof _createModel;
  /** Expand a declarative summary over a Frame or SemanticTable. */
  const summarize: typeof _summarize;
  /** Role-driven safe roll-up re-aggregating ratios as Σnum/Σden. */
  const rollup: typeof _rollup;
  /** Validate an untrusted JSON AnalyticalRequest against a SemanticModel and RequestPolicy. */
  const validateRequest: typeof _validateRequest;
  /** Non-throwing discriminated-union validator returning \`{ ok: true, value }\` or \`{ ok: false, error }\`. */
  const safeValidateRequest: typeof _safeValidateRequest;
  /** Validate and expand a governed JSON AnalyticalRequest into a core chdf Frame. */
  const fromRequest: typeof _fromRequest;
  /** Export TypeScript semantic model definitions as a portable \`core-chdf-overlay/v1\` JSON payload for \`chdf pull --overlay\`. */
  const semanticOverlay: typeof _semanticOverlay;
  /** Seal named frames into a SHA-256 manifest and server artifact (\`chdf/seal\`). */
  const seal: typeof _seal;
  /** Synthesize offline incremental (\`AggregatingMergeTree\`) or Refreshable \`MATERIALIZED VIEW\` DDL and read SQL (\`chdf/seal\`). */
  const synthesizeMv: typeof _synthesizeMv;
  /** Synthesize deterministic partition-chunked \`INSERT\` or atomic \`REPLACE PARTITION\` historical backfill plans (\`chdf/seal\`). */
  const synthesizeBackfill: typeof _synthesizeBackfill;
  /** Create a zero-dependency Web-Fetch server gateway for \`chdf seal --target endpoints\` (\`chdf/sealed\`). */
  const createSealedHandler: typeof _createSealedHandler;
  /** Create a guardrailed, zero-dependency MCP JSON-RPC 2.0 server over catalogs, semantic models, and sealed queries (\`chdf/mcp\`). */
  const createMcpServer: typeof _createMcpServer;
  /** Generate OpenAI, Anthropic, or Gemini function-calling tool schemas from a \`SemanticModel\`, \`SealManifest\`, or \`McpServerOptions\` (\`chdf/mcp\`). */
  const toLlmTools: typeof _toLlmTools;
  /** Generate Vercel AI SDK tool map from a \`SemanticModel\`, \`SealManifest\`, or \`McpServerOptions\` (\`chdf/mcp\`). */
  const toAiTools: typeof _toAiTools;
  /** Column-selector helpers (\`cols.numeric()\`, \`cols.match()\`, \`cols.except()\`, etc.). */
  const cols: typeof _cols;
  /** Declare an inline/local external table for dual execution and \`joinLocal()\`. */
  const externalTable: typeof _externalTable;
  /** Connection plugin mapping snake_case SQL columns to camelCase JS properties. */
  const camelCasePlugin: typeof _camelCasePlugin;
  /** Connection plugin enforcing tenant row-level security predicates. */
  const tenantRlsPlugin: typeof _tenantRlsPlugin;
  /** Compute column- and table-level lineage for a Frame or IR plan (\`chdf/seal\`). */
  const lineageOf: typeof _lineageOf;
  /** Diff two chdf IR plans semantically (\`chdf/seal\`). */
  const planDiff: typeof _planDiff;
  /** Encode a Table into pure-JS Apache Parquet bytes (\`chdf/parquet\`). */
  const writeParquet: typeof _writeParquet;
  /** Decode pure-JS Apache Parquet bytes into a Table (\`chdf/parquet\`). */
  const readParquet: typeof _readParquet;
  /** Inspect Apache Parquet metadata without decoding row groups (\`chdf/parquet\`). */
  const readParquetMetadata: typeof _readParquetMetadata;
  /** Read Apache Parquet bytes directly into a pure-JS \`LocalFrame\` (\`chdf/parquet\`). */
  const parquetToLocal: typeof _parquetToLocal;
  /** Create a ratio-safe hybrid pre-aggregation connector for cross-filtering (\`chdf/mosaic\`). */
  const createHybridPreaggConnector: typeof _createHybridPreaggConnector;
  /** Encode an \`AnalyticalRequest\` into deterministic URL query parameters (\`chdf/mosaic\`). */
  const requestToSearchParams: typeof _requestToSearchParams;
  /** Decode URL query parameters back into an \`AnalyticalRequest\` (\`chdf/mosaic\`). */
  const searchParamsToRequest: typeof _searchParamsToRequest;
  /** Export a semantic model or dataset array to Apache Ossie / OSI v0.1–v0.2 (\`chdf/ossie\`). */
  const toOssie: typeof _toOssie;
  /** Import an Apache Ossie / OSI document into chdf dataset metadata (\`chdf/ossie\`). */
  const fromOssie: typeof _fromOssie;
  /** Export table schemas and checks to ODCS v3.2 (\`chdf/contracts\`). */
  const toOdcs: typeof _toOdcs;
  /** Import an ODCS v3.2 data contract (\`chdf/contracts\`). */
  const fromOdcs: typeof _fromOdcs;
  /** Compile ODCS/statistical data-quality checks into one parameterized SELECT (\`chdf/contracts\`). */
  const compileDataChecks: typeof _compileDataChecks;
  /** Validate and freeze a provenance-linked \`AudienceView\` spec (\`chdf/audience\`). */
  const defineAudienceView: typeof _defineAudienceView;
  /** Render a CSP-strict, zero-CDN, SHA-256 provenance-linked HTML report (\`chdf/audience\`). */
  const renderAudienceHtml: typeof _renderAudienceHtml;
  /** Open an Apache Iceberg v1–v3 table directly on the edge over HTTP Range requests (\`chdf/lake\`). */
  const openIcebergTable: typeof _openIcebergTable;
  /** Execute an Iceberg query on edge within budget or escalate transparently to ClickHouse (\`chdf/lake\`). */
  const adaptiveExecute: typeof _adaptiveExecute;
  /** Produce a deterministic, JSON-safe cache key tuple for TanStack Query v5 and SWR (\`chdf/react\`). */
  const sealedQueryKey: typeof _sealedQueryKey;
  /** Build a TanStack Query v5 / SWR compatible descriptor for a sealed query (\`chdf/react\`). */
  const sealedQueryOptions: typeof _sealedQueryOptions;
  /** Build a TanStack Query v5 \`useInfiniteQuery\` cursor-pagination descriptor for a sealed query (\`chdf/react\`). */
  const sealedInfiniteQueryOptions: typeof _sealedInfiniteQueryOptions;
  /** Create a lazy, L10-pure Suspense / React 19 \`use()\` resource backed by a \`SealedClient\` (\`chdf/react\`). */
  const createSealedResource: typeof _createSealedResource;
  /** Hash canonical JSON payload with SHA-256 hex (\`chdf/receipt\`). */
  const hashPayload: typeof _hashPayload;
  /** Create an immutable, hash-chained unsigned or HMAC-SHA256 analytical receipt (\`chdf/receipt\`). */
  const createReceipt: typeof _createReceipt;
  /** Verify an unsigned or HMAC-SHA256 analytical receipt (\`chdf/receipt\`). */
  const verifyReceipt: typeof _verifyReceipt;
  /** Verify linkage and signatures across a chain of analytical receipts (\`chdf/receipt\`). */
  const verifyReceiptChain: typeof _verifyReceiptChain;
  /** Create an append-only cryptographic receipt ledger (\`chdf/receipt\`). */
  const createReceiptLedger: typeof _createReceiptLedger;
  /** Route a Frame between ClickHouse incremental MV, refreshable MV, and Feldera/DBSP SQL (\`chdf/seal\`). */
  const planIncrementalization: typeof _planIncrementalization;
  /** Emit L8 double-quoted Feldera/DBSP ANSI/Calcite DDL and materialized view SQL (\`chdf/seal\`). */
  const emitFelderaSql: typeof _emitFelderaSql;
  /** Core geospatial & H3 expression namespace (\`chdf\`). */
  const geo: typeof _geo;
  /** Guard valid finite WGS 84 lon/lat coordinates (\`chdf/geo\`). */
  const guardCoords: typeof _guardCoords;
  /** Guard valid non-zero H3 cell index (\`chdf/geo\`). */
  const guardH3: typeof _guardH3;
  /** Validate and brand a canonical H3 cell index literal (\`chdf/geo\`). */
  const h3Index: typeof _h3Index;
  /** Version-safe H3 cell index expression (\`chdf/geo\`). */
  const safeToH3: typeof _safeToH3;
  /** Distance-based spatial join (\`chdf/geo\`). */
  const spatialJoin: typeof _spatialJoin;
  /** K-nearest-neighbor spatial join (\`chdf/geo\`). */
  const nearestNeighbors: typeof _nearestNeighbors;
  /** Fanout-safe M:N areal crosswalk rollup (\`chdf/geo\`). */
  const geoCrosswalk: typeof _geoCrosswalk;
  /** Distance-decay kernel weight (\`chdf/geo\`). */
  const distanceDecay: typeof _distanceDecay;
  /** Inverse-distance weighting expression (\`chdf/geo\`). */
  const idwWeight: typeof _idwWeight;
  /** Comparable-sales distance & attribute similarity weight (\`chdf/geo\`). */
  const compWeighting: typeof _compWeighting;
  /** 2SFCA / E2SFCA spatial accessibility rollup (\`chdf/geo\`). */
  const spatialAccessibility: typeof _spatialAccessibility;
  /** Weighted geographic centroid aggregation (\`chdf/geo\`). */
  const weightedCentroid: typeof _weightedCentroid;
  /** Kernel spatial density estimation (\`chdf/geo\`). */
  const spatialDensity: typeof _spatialDensity;
  /** Getis-Ord Gi* spatial hotspot detection (\`chdf/geo\`). */
  const hotspotsGetisOrd: typeof _hotspotsGetisOrd;
  /** Convert WGS 84 lon/lat to slippy-map XYZ tile coordinates (\`chdf/geo\`). */
  const lonLatToTile: typeof _lonLatToTile;
  /** Compute WGS 84 bounding box for a slippy-map XYZ tile (\`chdf/geo\`). */
  const slippyTileBbox: typeof _slippyTileBbox;
  /** Compile a ClickHouse Mapbox Vector Tile (MVT) query (\`chdf/geo\`). */
  const mvtTileQuery: typeof _mvtTileQuery;
  /** Convert ClickHouse ring/tuple coordinates to GeoJSON Geometry (\`chdf/geo\`). */
  const toGeoJsonGeometry: typeof _toGeoJsonGeometry;
  /** Convert GeoJSON Geometry to ClickHouse coordinate arrays (\`chdf/geo\`). */
  const fromGeoJsonGeometry: typeof _fromGeoJsonGeometry;
  /** Decode ISO WKB / PostGIS EWKB geometry bytes (\`chdf/geo\`). */
  const parseWkb: typeof _parseWkb;
  /** Encode GeoJSON geometry to ISO WKB or EWKB bytes (\`chdf/geo\`). */
  const toWkb: typeof _toWkb;
  /** Parse WKT geometry string to GeoJSON (\`chdf/geo\`). */
  const parseWkt: typeof _parseWkt;
  /** Format GeoJSON geometry as WKT (\`chdf/geo\`). */
  const toWkt: typeof _toWkt;
  /** Build antimeridian-aware bbox filter predicate (\`chdf/geo\`). */
  const geoBboxFilter: typeof _geoBboxFilter;
  const toSource: typeof _toSource;
  const parseSource: typeof _parseSource;
  /** Plain-English explanation for any chdf function (e.g. \`help("wavg")\`, \`help("asofJoin")\`), or the full guide when called with no arguments. */
  const help: typeof _help;
  /** Full chdf DSL guide with plain-English explanations for every verb, operator, built-in, law, rule, and error code. */
  const guide: typeof _guide;
  /** List structured documentation records for all chdf functions and verbs. */
  const functionDocs: typeof _functionDocs;
  /** Look up structured documentation entries by exact chdf function name. */
  const lookupDoc: typeof _lookupDoc;
  /** Search chdf documentation by keyword (e.g. \`searchDocs("rolling")\`). */
  const searchDocs: typeof _searchDocs;
}

export {};
`;

// ---- Themes (Tufte archival paper light + Slate-Obsidian dark) --------------

let monacoInitialized = false;

function definePlaygroundThemes(): void {
  monaco.editor.defineTheme("chdf-light", {
    base: "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: "78746b", fontStyle: "italic" },
      { token: "keyword", foreground: "24527a", fontStyle: "bold" },
      { token: "string", foreground: "22665b" },
      { token: "number", foreground: "8f451d" },
      { token: "type", foreground: "5e3b8c" },
      { token: "type.identifier", foreground: "5e3b8c" },
      { token: "identifier", foreground: "1a1916" },
      { token: "delimiter", foreground: "666259" },
      { token: "operator", foreground: "1b3f5e" },
    ],
    colors: {
      "editor.background": "#fdfcf9",
      "editor.foreground": "#1a1916",
      "editor.lineHighlightBackground": "#f4f2ec",
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": "#dce6f0",
      "editor.inactiveSelectionBackground": "#e9eff5",
      "editorLineNumber.foreground": "#8e897f",
      "editorLineNumber.activeForeground": "#3c3a34",
      "editorCursor.foreground": "#1a1916",
      "editorIndentGuide.background1": "#e6e2d9",
      "editorIndentGuide.activeBackground1": "#cec8bc",
      "editorGutter.background": "#fdfcf9",
      "editorWidget.background": "#fdfcf9",
      "editorWidget.border": "#cec8bc",
      "editorSuggestWidget.background": "#fdfcf9",
      "editorSuggestWidget.border": "#cec8bc",
      "editorSuggestWidget.foreground": "#1a1916",
      "editorSuggestWidget.selectedBackground": "#eef3f7",
      "editorSuggestWidget.selectedForeground": "#1a1916",
      "editorSuggestWidget.selectedIconForeground": "#1a1916",
      "editorSuggestWidget.highlightForeground": "#1b3f5e",
      "editorSuggestWidget.focusHighlightForeground": "#1b3f5e",
      "editorHoverWidget.background": "#fdfcf9",
      "editorHoverWidget.border": "#cec8bc",
      "editorHoverWidget.foreground": "#1a1916",
      "scrollbarSlider.background": "#cec8bc80",
      "scrollbarSlider.hoverBackground": "#8e897f99",
    },
  });

  monaco.editor.defineTheme("chdf-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "7a8291", fontStyle: "italic" },
      { token: "keyword", foreground: "7cb0de", fontStyle: "bold" },
      { token: "string", foreground: "6ec4b4" },
      { token: "number", foreground: "dfa072" },
      { token: "type", foreground: "b79ee6" },
      { token: "type.identifier", foreground: "b79ee6" },
      { token: "identifier", foreground: "e6e3db" },
      { token: "delimiter", foreground: "928e84" },
      { token: "operator", foreground: "c6c2b7" },
    ],
    colors: {
      "editor.background": "#14171d",
      "editor.foreground": "#e6e3db",
      "editor.lineHighlightBackground": "#1a1e26",
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": "#243242",
      "editor.inactiveSelectionBackground": "#1c2430",
      "editorLineNumber.foreground": "#67645d",
      "editorLineNumber.activeForeground": "#928e84",
      "editorCursor.foreground": "#e6e3db",
      "editorIndentGuide.background1": "#252a33",
      "editorIndentGuide.activeBackground1": "#383f4d",
      "editorGutter.background": "#14171d",
      "editorWidget.background": "#161a21",
      "editorWidget.border": "#383f4d",
      "editorSuggestWidget.background": "#161a21",
      "editorSuggestWidget.border": "#383f4d",
      "editorSuggestWidget.foreground": "#e6e3db",
      "editorSuggestWidget.selectedBackground": "#172330",
      "editorSuggestWidget.selectedForeground": "#e6e3db",
      "editorSuggestWidget.selectedIconForeground": "#e6e3db",
      "editorSuggestWidget.highlightForeground": "#9bc5e9",
      "editorSuggestWidget.focusHighlightForeground": "#9bc5e9",
      "editorHoverWidget.background": "#161a21",
      "editorHoverWidget.border": "#383f4d",
      "editorHoverWidget.foreground": "#e6e3db",
      "scrollbarSlider.background": "#383f4d80",
      "scrollbarSlider.hoverBackground": "#67645d99",
    },
  });
}

// ---- Human-legible QuickInfo hover provider ---------------------------------

interface TsSymbolDisplayPart {
  readonly text: string;
  readonly kind?: string;
}

interface TsJSDocTagInfo {
  readonly name: string;
  readonly text?: string | readonly TsSymbolDisplayPart[];
}

interface TsQuickInfo {
  readonly textSpan: { readonly start: number; readonly length: number };
  readonly displayParts?: readonly TsSymbolDisplayPart[];
  readonly documentation?: readonly TsSymbolDisplayPart[];
  readonly tags?: readonly TsJSDocTagInfo[];
}

function partsToString(parts: readonly TsSymbolDisplayPart[] | undefined): string {
  if (!parts || parts.length === 0) return "";
  return parts.map((p) => p.text).join("");
}

function formatTagInfo(tag: TsJSDocTagInfo): string {
  const body = typeof tag.text === "string" ? tag.text : partsToString(tag.text);
  return body ? `*@${tag.name}* — ${body}` : `*@${tag.name}*`;
}

function extractQuotedLiterals(src: string): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /"([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const val = m[1]!;
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function summarizeSemanticModelHover(cleanedDisplay: string): string | null {
  if (!cleanedDisplay.includes("SemanticModel<") && !cleanedDisplay.includes("SemanticTable<")) return null;
  const measuresMatch = /readonly measures:\s*([^;}\n]+)/.exec(cleanedDisplay);
  const dimsMatch = /readonly dimensions:\s*([^;}\n]+)/.exec(cleanedDisplay);
  const relsMatch = /readonly relations:\s*([^;}\n]+)/.exec(cleanedDisplay);
  const measures = measuresMatch ? extractQuotedLiterals(measuresMatch[1]!) : [];
  const dims = dimsMatch ? extractQuotedLiterals(dimsMatch[1]!) : [];
  const rels = relsMatch ? extractQuotedLiterals(relsMatch[1]!) : [];
  const lines: string[] = [
    cleanedDisplay.includes("SemanticTable<") ? "**Semantic Table**" : "**Semantic Model**",
  ];
  if (measures.length) lines.push(`- **Measures:** ${measures.map((x) => `\`${x}\``).join(", ")}`);
  if (dims.length) lines.push(`- **Dimensions:** ${dims.map((x) => `\`${x}\``).join(", ")}`);
  if (rels.length) lines.push(`- **Relations:** ${rels.map((x) => `\`${x}\``).join(", ")}`);
  return lines.length > 1 ? lines.join("\n") : null;
}

const pickGuideDoc = (symbolName: string, rawDisplay: string) =>
  pickSharedGuideDoc(symbolName, rawDisplay, lookupDoc);

function registerCleanHoverProvider(): void {
  monaco.languages.registerHoverProvider("typescript", {
    async provideHover(model, position): Promise<monaco.languages.Hover | null> {
      try {
        const getWorker = await monaco.typescript.getTypeScriptWorker();
        const worker = await getWorker(model.uri);
        if (model.isDisposed()) return null;
        const offset = model.getOffsetAt(position);
        const info = (await worker.getQuickInfoAtPosition(model.uri.toString(), offset)) as TsQuickInfo | undefined;
        if (!info || model.isDisposed()) return null;

        const rawDisplay = partsToString(info.displayParts);
        const cleanedDisplay = cleanTsHoverText(rawDisplay).trim();
        let docText = partsToString(info.documentation).trim();
        const tagsText = info.tags?.length ? info.tags.map(formatTagInfo).join("\n\n") : "";
        const modelSummary = summarizeSemanticModelHover(cleanedDisplay);
        const quietSig = simplifyTypeSignature(cleanedDisplay);

        // Enrich with plain-English chdf/guide explanation when TS QuickInfo has no JSDoc.
        let exampleLine = "";
        if (!docText && !modelSummary) {
          const startPosForWord = model.getPositionAt(info.textSpan.start);
          const endPosForWord = model.getPositionAt(info.textSpan.start + info.textSpan.length);
          const hoveredText = model.getValueInRange(
            new monaco.Range(startPosForWord.lineNumber, startPosForWord.column, endPosForWord.lineNumber, endPosForWord.column),
          );
          const linePrefix = model.getLineContent(startPosForWord.lineNumber).slice(0, startPosForWord.column - 1);
          const dottedPrefix = /([A-Za-z_]\w*)\.$/.exec(linePrefix)?.[1];
          const lookupKey =
            dottedPrefix && ["str", "bytes", "dt", "arr", "map", "geo", "cols", "t", "ts", "exact", "law", "build", "param", "qf", "macro", "futures", "otel", "analytics", "genai", "ops"].includes(dottedPrefix)
              ? `${dottedPrefix}.${hoveredText}`
              : hoveredText;
          const fallback = pickGuideDoc(lookupKey, rawDisplay);
          if (fallback) {
            docText = fallback.summary;
            if (fallback.example) exampleLine = `Example: \`${fallback.example}\``;
          }
        }

        // Human-first layout: plain-English summary & catalog docs on top, concise type quietly below.
        const contents: monaco.IMarkdownString[] = [];
        if (modelSummary) {
          contents.push({ value: modelSummary });
        }
        const docParts = [docText, exampleLine, tagsText].filter(Boolean).join("\n\n");
        if (docParts) {
          contents.push({ value: docParts });
        }
        if (quietSig && !modelSummary) {
          contents.push({ value: `\`${quietSig}\`` });
        }
        if (contents.length === 0) return null;

        const startPos = model.getPositionAt(info.textSpan.start);
        const endPos = model.getPositionAt(info.textSpan.start + info.textSpan.length);
        return {
          range: new monaco.Range(startPos.lineNumber, startPos.column, endPos.lineNumber, endPos.column),
          contents,
        };
      } catch {
        return null;
      }
    },
  });
}

interface TsCompletionEntry {
  readonly name: string;
  readonly kind: string;
  readonly kindModifiers?: string;
  readonly sortText?: string;
  readonly insertText?: string;
  readonly replacementSpan?: { readonly start: number; readonly length: number };
}

interface TsCompletionInfo {
  readonly isGlobalCompletion?: boolean;
  readonly isMemberCompletion?: boolean;
  readonly entries: readonly TsCompletionEntry[];
}

interface TsCompletionEntryDetails {
  readonly name: string;
  readonly kind: string;
  readonly displayParts?: readonly TsSymbolDisplayPart[];
  readonly documentation?: readonly TsSymbolDisplayPart[];
  readonly tags?: readonly TsJSDocTagInfo[];
}

interface CleanCompletionItem extends monaco.languages.CompletionItem {
  readonly _chdfUri?: monaco.Uri;
  readonly _chdfOffset?: number;
  readonly _chdfEntryName?: string;
}

const CHDF_SANDBOX_GLOBALS = new Set<string>([
  "db",
  "conn",
  "uploaded",
  "uploadedFrame",
  "t",
  "param",
  "count",
  "desc",
  "asc",
  "lit",
  "ago",
  "agoDate",
  "now",
  "all",
  "any",
  "concat",
  "concatWs",
  "when",
  "dictGet",
  "law",
  "expr",
  "where",
  "window",
  "rowNumber",
  "rank",
  "denseRank",
  "ntile",
  "percentRank",
  "cumeDist",
  "nthValue",
  "windowFunnel",
  "coalesce",
  "greatest",
  "least",
  "subquery",
  "fn",
  "aggFn",
  "sql",
  "formatSql",
  "encodeCursor",
  "decodeCursor",
  "tableRef",
  "defineTable",
  "planMigration",
  "snapshotToDdl",
  "snapshotFromTables",
  "mapToLocalEngine",
  "fromDdl",
  "fromStandardSchema",
  "file",
  "url",
  "s3",
  "r2",
  "sqlite",
  "postgres",
  "mysql",
  "iceberg",
  "deltaLake",
  "s3Tables",
  "catalogTable",
  "icebergS3",
  "s3TablesCatalogDDL",
  "fileExpr",
  "urlExpr",
  "s3Expr",
  "r2Expr",
  "sqliteExpr",
  "postgresExpr",
  "mysqlExpr",
  "icebergExpr",
  "icebergS3Expr",
  "deltaLakeExpr",
  "S3_VIRTUAL_COLUMNS",
  "catalog",
  "canonicalize",
  "planHash",
  "loadPlan",
  "rolesOf",
  "build",
  "wireParams",
  "ChdfError",
  "ts",
  "exact",
  "qf",
  "otel",
  "macro",
  "futures",
  "analytics",
  "genai",
  "ops",
  "toLocal",
  "fromCsv",
  "fromTsv",
  "fromJson",
  "fromNdjson",
  "fromRows",
  "fromArrow",
  "toCsv",
  "toTsv",
  "toJson",
  "toJsonSchema",
  "toMarkdown",
  "toNdjson",
  "toSerializableRows",
  "createModel",
  "defineModel",
  "summarize",
  "rollup",
  "validateRequest",
  "safeValidateRequest",
  "fromRequest",
  "semanticOverlay",
  "seal",
  "synthesizeMv",
  "synthesizeBackfill",
  "createSealedHandler",
  "createMcpServer",
  "toLlmTools",
  "toAiTools",
  "cols",
  "externalTable",
  "camelCasePlugin",
  "tenantRlsPlugin",
  "lineageOf",
  "planDiff",
  "writeParquet",
  "readParquet",
  "readParquetMetadata",
  "parquetToLocal",
  "createHybridPreaggConnector",
  "requestToSearchParams",
  "searchParamsToRequest",
  "toOssie",
  "fromOssie",
  "toOdcs",
  "fromOdcs",
  "compileDataChecks",
  "defineAudienceView",
  "renderAudienceHtml",
  "openIcebergTable",
  "adaptiveExecute",
  "sealedQueryKey",
  "sealedQueryOptions",
  "sealedInfiniteQueryOptions",
  "createSealedResource",
  "hashPayload",
  "createReceipt",
  "verifyReceipt",
  "verifyReceiptChain",
  "createReceiptLedger",
  "planIncrementalization",
  "emitFelderaSql",
  "geo",
  "guardCoords",
  "guardH3",
  "h3Index",
  "safeToH3",
  "spatialJoin",
  "nearestNeighbors",
  "geoCrosswalk",
  "distanceDecay",
  "idwWeight",
  "compWeighting",
  "spatialAccessibility",
  "weightedCentroid",
  "spatialDensity",
  "hotspotsGetisOrd",
  "lonLatToTile",
  "slippyTileBbox",
  "mvtTileQuery",
  "toGeoJsonGeometry",
  "fromGeoJsonGeometry",
  "parseWkb",
  "toWkb",
  "parseWkt",
  "toWkt",
  "geoBboxFilter",
  "toSource",
  "parseSource",
  "help",
  "guide",
  "functionDocs",
  "lookupDoc",
  "searchDocs",
]);

const NOISY_ES_GLOBALS = new Set<string>([
  "AggregateError",
  "ArrayBuffer",
  "Atomics",
  "BigInt64Array",
  "BigUint64Array",
  "DataView",
  "EvalError",
  "FinalizationRegistry",
  "Float32Array",
  "Float64Array",
  "Function",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "Intl",
  "Proxy",
  "RangeError",
  "ReferenceError",
  "Reflect",
  "SharedArrayBuffer",
  "Symbol",
  "SyntaxError",
  "TypeError",
  "URIError",
  "Uint8Array",
  "Uint8ClampedArray",
  "Uint16Array",
  "Uint32Array",
  "WeakMap",
  "WeakRef",
  "WeakSet",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
  "escape",
  "eval",
  "globalThis",
  "isFinite",
  "isNaN",
  "parseFloat",
  "parseInt",
  "unescape",
]);

function isQuotedLiteralName(name: string): boolean {
  return (
    name.length >= 2 &&
    ((name.startsWith('"') && name.endsWith('"')) || (name.startsWith("'") && name.endsWith("'")))
  );
}

function getStringLiteralContext(
  lineText: string,
  column: number,
): { readonly quote: '"' | "'"; readonly startCol: number; readonly endCol: number } | null {
  const prefix = lineText.slice(0, column - 1);
  let quote: '"' | "'" | null = null;
  let startCol = 1;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i]!;
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
    } else {
      if (ch === "/" && prefix[i + 1] === "/") return null;
      if (ch === '"' || ch === "'") {
        quote = ch;
        startCol = i + 2; // 1-based column immediately after opening quote
      }
    }
  }
  if (!quote) return null;

  // Scan forward for the matching closing quote on the same line so replacing inside `"old"` stays clean.
  let endCol = column;
  for (let i = column - 1; i < lineText.length; i++) {
    const ch = lineText[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === quote) {
      endCol = i + 1; // 1-based column right before closing quote
      break;
    }
  }
  return { quote, startCol, endCol };
}

function convertTsCompletionKind(kind: string): monaco.languages.CompletionItemKind {
  switch (kind) {
    case "primitive type":
    case "keyword":
      return monaco.languages.CompletionItemKind.Keyword;
    case "var":
    case "let":
    case "const":
    case "local var":
    case "parameter":
      return monaco.languages.CompletionItemKind.Variable;
    case "property":
    case "getter":
    case "setter":
      return monaco.languages.CompletionItemKind.Field;
    case "function":
    case "local function":
    case "method":
    case "construct":
    case "call":
    case "index":
      return monaco.languages.CompletionItemKind.Method;
    case "enum":
    case "enum member":
      return monaco.languages.CompletionItemKind.Enum;
    case "string":
      return monaco.languages.CompletionItemKind.Value;
    case "module":
    case "external module name":
      return monaco.languages.CompletionItemKind.Module;
    case "class":
      return monaco.languages.CompletionItemKind.Class;
    case "interface":
    case "type":
      return monaco.languages.CompletionItemKind.Interface;
    default:
      return monaco.languages.CompletionItemKind.Property;
  }
}

function cleanCompletionDetail(rawDisplay: string, entryName: string, docText: string): string {
  // For catalog tables, prefer concise table summary (`30.2M rows · ReplicatedMergeTree`) from JSDoc.
  if (rawDisplay.includes("CatalogTable<") && docText) {
    const firstLine = docText.split("\n")[0]?.replace(/`/g, "").trim() ?? "";
    const parts = firstLine.split("·").map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      return parts.slice(1).join(" · ");
    }
  }
  const cleaned = cleanTsHoverText(rawDisplay).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  let concise = simplifyTypeSignature(cleaned);
  // Drop leading `<name>: ` when the completion row already shows `<name>` on the left.
  const namePrefix = `${entryName}: `;
  if (concise.startsWith(namePrefix)) {
    concise = concise.slice(namePrefix.length);
  }
  if (concise === entryName) return "";
  if (concise.length > 76) {
    concise = `${concise.slice(0, 73)}…`;
  }
  return concise;
}

function registerCleanCompletionProvider(): void {
  monaco.languages.registerCompletionItemProvider("typescript", {
    triggerCharacters: [".", '"', "'", "(", "["],

    async provideCompletionItems(
      model,
      position,
      context,
    ): Promise<monaco.languages.CompletionList | null> {
      try {
        const getWorker = await monaco.typescript.getTypeScriptWorker();
        const worker = await getWorker(model.uri);
        if (model.isDisposed()) return null;

        const offset = model.getOffsetAt(position);
        const info = (await worker.getCompletionsAtPosition(
          model.uri.toString(),
          offset,
        )) as TsCompletionInfo | undefined;
        if (!info || !info.entries?.length || model.isDisposed()) {
          return { suggestions: [] };
        }

        const lineText = model.getLineContent(position.lineNumber);
        const strCtx = getStringLiteralContext(lineText, position.column);
        const wordInfo = model.getWordUntilPosition(position);
        const wordRange = new monaco.Range(
          position.lineNumber,
          wordInfo.startColumn,
          position.lineNumber,
          wordInfo.endColumn,
        );
        const stringRange = strCtx
          ? new monaco.Range(position.lineNumber, strCtx.startCol, position.lineNumber, strCtx.endCol)
          : null;

        const isBracketTrigger = context.triggerCharacter === "(" || context.triggerCharacter === "[";
        const isQuoteTrigger = context.triggerCharacter === '"' || context.triggerCharacter === "'";
        const isGlobal = Boolean(info.isGlobalCompletion) && !info.isMemberCompletion;

        const suggestions: CleanCompletionItem[] = [];
        for (const entry of info.entries) {
          const isLiteral = entry.kind === "string" || isQuotedLiteralName(entry.name);

          // On `(` or `[` auto-trigger, only show typed string-literal candidates (columns, Enum values)
          // so numeric/predicate calls like `limit(` or `r.price.gt(` stay uncluttered.
          if (isBracketTrigger && !isLiteral) continue;

          // Inside a string literal (`"..."` / `'...'`), never fall back to global JS identifiers.
          if ((strCtx || isQuoteTrigger) && isGlobal && !isLiteral) continue;

          // Drop noisy ES2022 runtime globals (AggregateError, Atomics, DataView, ...) from global scope.
          if (isGlobal && NOISY_ES_GLOBALS.has(entry.name)) continue;

          // Compute exact replacement span.
          let range: monaco.IRange = wordRange;
          if (entry.replacementSpan) {
            const p1 = model.getPositionAt(entry.replacementSpan.start);
            const p2 = model.getPositionAt(entry.replacementSpan.start + entry.replacementSpan.length);
            range = new monaco.Range(p1.lineNumber, p1.column, p2.lineNumber, p2.column);
          } else if (stringRange) {
            range = stringRange;
          }

          // Prioritize string literals, local parameters (`r`), primary handles (`db`, `conn`), and chdf globals ahead of JS globals.
          let sortPrefix = "5";
          if (isLiteral) {
            sortPrefix = "0";
          } else if (isGlobal) {
            if (
              entry.kind === "parameter" ||
              entry.kind === "local var" ||
              entry.kind === "local function"
            ) {
              sortPrefix = "1";
            } else if (entry.name === "db" || entry.name === "conn") {
              sortPrefix = "2";
            } else if (CHDF_SANDBOX_GLOBALS.has(entry.name)) {
              sortPrefix = "3";
            } else if (entry.kind === "keyword") {
              sortPrefix = "4";
            } else {
              sortPrefix = "6";
            }
          }

          const tags: monaco.languages.CompletionItemTag[] = [];
          if (entry.kindModifiers?.includes("deprecated")) {
            tags.push(monaco.languages.CompletionItemTag.Deprecated);
          }

          suggestions.push({
            label: entry.name,
            insertText: entry.insertText ?? entry.name,
            kind: convertTsCompletionKind(entry.kind),
            sortText: `${sortPrefix}_${entry.sortText ?? "11"}_${entry.name}`,
            range,
            ...(tags.length ? { tags } : {}),
            _chdfUri: model.uri,
            _chdfOffset: offset,
            _chdfEntryName: entry.name,
          });
        }

        return { suggestions };
      } catch {
        return { suggestions: [] };
      }
    },

    async resolveCompletionItem(item): Promise<monaco.languages.CompletionItem> {
      const cleanItem = item as CleanCompletionItem;
      if (!cleanItem._chdfUri || cleanItem._chdfOffset === undefined || !cleanItem._chdfEntryName) {
        return item;
      }
      try {
        const getWorker = await monaco.typescript.getTypeScriptWorker();
        const worker = await getWorker(cleanItem._chdfUri);
        const details = (await worker.getCompletionEntryDetails(
          cleanItem._chdfUri.toString(),
          cleanItem._chdfOffset,
          cleanItem._chdfEntryName,
        )) as TsCompletionEntryDetails | undefined;
        if (!details) return item;

        const rawDisplay = partsToString(details.displayParts);
        const cleanedFull = cleanTsHoverText(rawDisplay).trim();
        let docText = partsToString(details.documentation).trim();
        if (!docText) {
          const fallback = pickGuideDoc(details.name, rawDisplay);
          if (fallback) docText = fallback.summary;
        }
        const detail = cleanCompletionDetail(rawDisplay, details.name, docText);
        const tagsText = details.tags?.length ? details.tags.map(formatTagInfo).join("\n\n") : "";
        const modelSummary = summarizeSemanticModelHover(cleanedFull);
        const quietSig = simplifyTypeSignature(cleanedFull);
        const docSections: string[] = [];
        if (modelSummary) docSections.push(modelSummary);
        if (docText) docSections.push(docText);
        if (tagsText) docSections.push(tagsText);
        const isDuplicateFieldSig = Boolean(detail) && (quietSig === detail || quietSig === `${details.name}: ${detail}`);
        const isCatalogTable = rawDisplay.includes("CatalogTable<");
        if (quietSig && quietSig !== details.name && !modelSummary && !isDuplicateFieldSig && !isCatalogTable) {
          docSections.push(`\`${quietSig}\``);
        }

        return {
          ...item,
          detail: detail || undefined,
          ...(docSections.length ? { documentation: { value: docSections.join("\n\n") } } : {}),
        };
      } catch {
        return item;
      }
    },
  });
}

let catalogExtraLib: monaco.IDisposable | null = null;
let uploadedExtraLib: monaco.IDisposable | null = null;
let currentCatalogDts = "";
let currentUploadedDts = "";

function initMonacoOnce(): void {
  if (monacoInitialized) return;
  monacoInitialized = true;
  ensureMonacoEnvironment();
  definePlaygroundThemes();

  const tsDefaults = monaco.typescript.typescriptDefaults;
  tsDefaults.setEagerModelSync(true);
  tsDefaults.setCompilerOptions({
    target: monaco.typescript.ScriptTarget.ESNext,
    module: monaco.typescript.ModuleKind.ESNext,
    moduleResolution: monaco.typescript.ModuleResolutionKind.NodeJs,
    strict: true,
    allowNonTsExtensions: true,
    noEmit: false,
    lib: ["es2022"],
    noUnusedLocals: false,
    noUnusedParameters: false,
  });
  tsDefaults.setDiagnosticsOptions({
    noSemanticValidation: false,
    noSyntaxValidation: false,
    // Permit top-level `await` in Scratchpad snippets without forcing `export {}`
    diagnosticCodesToIgnore: [1375, 1378],
  });
  // Replace raw built-in completions & hover with our clean chdf providers
  tsDefaults.setModeConfiguration({
    completionItems: false,
    hovers: false,
    documentSymbols: true,
    definitions: true,
    references: true,
    documentHighlights: true,
    rename: true,
    diagnostics: true,
    documentRangeFormattingEdits: true,
    signatureHelp: true,
    onTypeFormattingEdits: true,
    codeActions: true,
    inlayHints: false,
  });

  for (const [uri, content] of Object.entries(EXTRA_LIBS)) {
    const disp = tsDefaults.addExtraLib(content, uri);
    if (uri === "file:///playground.catalog.d.ts") {
      catalogExtraLib = disp;
      currentCatalogDts = content;
    }
  }
  tsDefaults.addExtraLib(SANDBOX_ENV_DTS, "file:///env.d.ts");

  registerCleanCompletionProvider();
  registerCleanHoverProvider();
}

// ---- Synchronous TS fallback stripper + Monaco worker transpiler ------------

/**
 * Fast synchronous TypeScript eraser for immediate <1 ms offline compilation while
 * Monaco's TypeScript worker warms up. Most chdf chains are already valid JS; this
 * strips common scratchpad annotations (`as const`, `as Type`, `satisfies Type`,
 * `import type`, simple `const x: Type =`, and arrow parameter annotations) safely
 * while skipping string literals and comments.
 */
export function stripSimpleTs(code: string): string {
  // Fast path: if there are no TS-only keywords/annotations beyond plain chdf JS, return immediately.
  if (!/\b(?:import\s+type|interface\s+|type\s+[A-Z]|as\s+|satisfies\s+)\b|:\s*[A-Z][A-Za-z0-9_<>\[\]|&\s]*[=,)]/.test(code)) {
    return code;
  }

  let out = "";
  const n = code.length;
  let i = 0;

  while (i < n) {
    const ch = code[i]!;
    // Preserve strings verbatim
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      out += code.slice(i, j);
      i = j;
      continue;
    }
    // Preserve line comments verbatim
    if (ch === "/" && code[i + 1] === "/") {
      let j = i + 2;
      while (j < n && code[j] !== "\n") j++;
      out += code.slice(i, j);
      i = j;
      continue;
    }
    // Preserve block comments verbatim
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      const j = end >= 0 ? end + 2 : n;
      out += code.slice(i, j);
      i = j;
      continue;
    }

    const slice = code.slice(i);

    // Strip `import type ...;`
    const importTypeMatch = /^import\s+type\b[^;\n]*;?\s*/.exec(slice);
    if (importTypeMatch) {
      i += importTypeMatch[0].length;
      continue;
    }

    // Strip `as const` / `as TypeName` / `satisfies TypeName`
    const asMatch = /^(?:\s+(?:as|satisfies)\s+)(?:const\b|[A-Za-z_$][\w$.]*(?:<[^()=;,\n]*>)?(?:\[\])*)/.exec(slice);
    if (asMatch && out.length > 0 && /[A-Za-z0-9_$)\]"'`]$/.test(out)) {
      i += asMatch[0].length;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/** Transpile TypeScript to JavaScript using Monaco's TS worker, with synchronous fallback. */
export async function transpileTs(code: string, modelUri?: monaco.Uri): Promise<string> {
  if (!modelUri) return stripSimpleTs(code);
  try {
    const getWorker = await monaco.typescript.getTypeScriptWorker();
    const worker = await getWorker(modelUri);
    const emit = await worker.getEmitOutput(modelUri.toString());
    const jsFile = emit.outputFiles.find((f) => f.name.endsWith(".js"));
    if (jsFile && typeof jsFile.text === "string" && jsFile.text.trim().length > 0) {
      return jsFile.text;
    }
  } catch {
    // Fall back to synchronous stripper if worker is still starting
  }
  return stripSimpleTs(code);
}

// ---- Public Editor Wrapper --------------------------------------------------

export interface EditorDiagnostic {
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly rawMessage: string;
  readonly startLineNumber: number;
  readonly startColumn: number;
  readonly endLineNumber: number;
  readonly endColumn: number;
  readonly code?: string;
}

export interface CreateEditorOptions {
  readonly initialValue: string;
  readonly theme: "light" | "dark";
  readonly onChange: (code: string) => void;
  readonly onRun: () => void;
  readonly onOpenAvailable?: () => void;
  readonly onDiagnostics?: (diagnostics: readonly EditorDiagnostic[]) => void;
}

export interface PlaygroundEditor {
  getValue(): string;
  setValue(code: string): void;
  insertText(text: string): void;
  focus(): void;
  setCursor(line: number, column: number): void;
  revealPosition(line: number, column: number): void;
  triggerSuggest(): void;
  setTheme(theme: "light" | "dark"): void;
  setCatalogTypes(dts: string | null): void;
  setUploadedTypes(dts: string | null): void;
  layout(): void;
  getDiagnostics(): readonly EditorDiagnostic[];
  validateCurrent(): Promise<readonly EditorDiagnostic[]>;
  transpileSync(code?: string): string;
  transpileCurrent(): Promise<string>;
  getModel(): monaco.editor.ITextModel;
  getRawEditor(): monaco.editor.IStandaloneCodeEditor;
  dispose(): void;
}

const MAIN_MODEL_URI = monaco.Uri.parse("file:///main.ts");

function readModelDiagnostics(uri: monaco.Uri): readonly EditorDiagnostic[] {
  const markers = monaco.editor.getModelMarkers({ resource: uri });
  const out: EditorDiagnostic[] = [];
  for (const m of markers) {
    if (m.severity !== monaco.MarkerSeverity.Error && m.severity !== monaco.MarkerSeverity.Warning) continue;
    const codeStr = typeof m.code === "string" ? m.code : m.code && typeof m.code === "object" ? m.code.value : undefined;
    out.push({
      severity: m.severity === monaco.MarkerSeverity.Error ? "error" : "warning",
      message: cleanTsHoverText(m.message),
      rawMessage: m.message,
      startLineNumber: m.startLineNumber,
      startColumn: m.startColumn,
      endLineNumber: m.endLineNumber,
      endColumn: m.endColumn,
      ...(codeStr ? { code: codeStr } : {}),
    });
  }
  return out;
}

export function createEditor(container: HTMLElement, options: CreateEditorOptions): PlaygroundEditor {
  initMonacoOnce();

  const existing = monaco.editor.getModel(MAIN_MODEL_URI);
  const model = existing ?? monaco.editor.createModel(options.initialValue, "typescript", MAIN_MODEL_URI);
  if (existing) {
    model.setValue(options.initialValue);
  }

  const editor = monaco.editor.create(container, {
    model,
    theme: options.theme === "dark" ? "chdf-dark" : "chdf-light",
    language: "typescript",
    automaticLayout: true,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    lineNumbers: "on",
    lineNumbersMinChars: 2,
    glyphMargin: false,
    folding: false,
    renderLineHighlight: "line",
    fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace',
    fontSize: 13,
    lineHeight: 21,
    tabSize: 2,
    insertSpaces: true,
    padding: { top: 10, bottom: 10 },
    overviewRulerBorder: false,
    overviewRulerLanes: 0,
    hideCursorInOverviewRuler: true,
    scrollbar: {
      verticalScrollbarSize: 8,
      horizontalScrollbarSize: 8,
      useShadows: false,
    },
    wordBasedSuggestions: "off",
    suggestOnTriggerCharacters: true,
    suggest: {
      showKeywords: true,
      showSnippets: false,
      showWords: false,
      preview: true,
      showStatusBar: true,
    },
    quickSuggestions: {
      other: true,
      comments: false,
      strings: true,
    },
    quickSuggestionsDelay: 80,
    parameterHints: {
      enabled: true,
    },
    hover: {
      enabled: "on",
      delay: 180,
    },
    fixedOverflowWidgets: true,
  });

  if (typeof document !== "undefined" && document.fonts?.ready) {
    void document.fonts.ready.then(() => {
      if (!model.isDisposed()) {
        monaco.editor.remeasureFonts();
      }
    });
  }

  // Cmd/Ctrl+Enter executes Run Live
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
    options.onRun();
  });

  // macOS-safe autocomplete shortcuts (Ctrl+Space switches input language and Cmd+Space opens Spotlight on macOS).
  // Option+Esc (native macOS / VS Code completion), Cmd/Ctrl+I (VS Code secondary triggerSuggest), and Ctrl+I.
  const openSuggest = (): void => {
    editor.trigger("chdf", "editor.action.triggerSuggest", {});
  };
  editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.Escape, openSuggest);
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI, openSuggest);
  editor.addCommand(monaco.KeyMod.WinCtrl | monaco.KeyCode.KeyI, openSuggest);

  // Cmd/Ctrl+K opens the plain-English "What's Available" explorer popup
  if (options.onOpenAvailable) {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK, () => {
      options.onOpenAvailable?.();
    });
  }

  let suppressChange = false;
  let cachedEmitVersion = -1;
  let cachedEmitJs = "";
  let currentDiagnostics: readonly EditorDiagnostic[] = [];

  const warmEmit = (): void => {
    const ver = model.getVersionId();
    const src = model.getValue();
    void transpileTs(src, model.uri).then((js) => {
      if (!model.isDisposed() && model.getVersionId() === ver) {
        cachedEmitVersion = ver;
        cachedEmitJs = js;
      }
    });
  };
  warmEmit();

  const changeSub = model.onDidChangeContent(() => {
    warmEmit();
    if (suppressChange) return;
    options.onChange(model.getValue());
  });

  const markerSub = monaco.editor.onDidChangeMarkers((uris) => {
    if (!uris.some((u) => u.toString() === model.uri.toString())) return;
    currentDiagnostics = readModelDiagnostics(model.uri);
    options.onDiagnostics?.(currentDiagnostics);
  });

  return {
    getValue(): string {
      return model.getValue();
    },

    setValue(code: string): void {
      if (model.getValue() === code) return;
      suppressChange = true;
      try {
        editor.trigger("chdf", "hideSuggestWidget", {});
        editor.setPosition({ lineNumber: 1, column: 1 });
        model.setValue(code);
        editor.setPosition({ lineNumber: 1, column: 1 });
        editor.setScrollTop(0);
      } finally {
        suppressChange = false;
      }
      warmEmit();
    },

    insertText(text: string): void {
      const sel = editor.getSelection() ?? new monaco.Selection(1, 1, 1, 1);
      editor.executeEdits("chdf-insert", [{ range: sel, text, forceMoveMarkers: true }]);
      editor.focus();
    },

    focus(): void {
      editor.focus();
    },

    setCursor(line: number, column: number): void {
      const clampedLine = Math.max(1, Math.min(line, model.getLineCount()));
      const maxCol = model.getLineMaxColumn(clampedLine);
      const clampedCol = Math.max(1, Math.min(column, maxCol));
      editor.setPosition({ lineNumber: clampedLine, column: clampedCol });
      editor.revealPositionInCenterIfOutsideViewport({ lineNumber: clampedLine, column: clampedCol });
      editor.focus();
    },

    revealPosition(line: number, column: number): void {
      this.setCursor(line, column);
    },

    triggerSuggest(): void {
      editor.focus();
      editor.trigger("chdf", "editor.action.triggerSuggest", {});
    },

    setTheme(theme: "light" | "dark"): void {
      monaco.editor.setTheme(theme === "dark" ? "chdf-dark" : "chdf-light");
    },

    setCatalogTypes(dts: string | null): void {
      const nextDts = dts ?? (EXTRA_LIBS["file:///playground.catalog.d.ts"] ?? "");
      if (nextDts === currentCatalogDts) return;
      catalogExtraLib?.dispose();
      catalogExtraLib = monaco.typescript.typescriptDefaults.addExtraLib(
        nextDts,
        "file:///playground.catalog.d.ts",
      );
      currentCatalogDts = nextDts;
      warmEmit();
    },

    setUploadedTypes(dts: string | null): void {
      const nextDts = dts ?? "";
      if (nextDts === currentUploadedDts) return;
      uploadedExtraLib?.dispose();
      uploadedExtraLib = nextDts
        ? monaco.typescript.typescriptDefaults.addExtraLib(nextDts, "file:///uploaded.d.ts")
        : null;
      currentUploadedDts = nextDts;
      warmEmit();
    },

    layout(): void {
      editor.layout();
    },

    getDiagnostics(): readonly EditorDiagnostic[] {
      return readModelDiagnostics(model.uri);
    },

    async validateCurrent(): Promise<readonly EditorDiagnostic[]> {
      const getWorker = await monaco.typescript.getTypeScriptWorker();
      const worker = await getWorker(model.uri);
      const uriStr = model.uri.toString();
      const [syn, sem] = await Promise.all([
        worker.getSyntacticDiagnostics(uriStr),
        worker.getSemanticDiagnostics(uriStr),
      ]);
      const ignored = new Set([1375, 1378]);
      const flatten = (msg: string | { readonly messageText: string; readonly next?: readonly unknown[] }): string => {
        if (typeof msg === "string") return msg;
        const rest = Array.isArray(msg.next)
          ? msg.next.map((n) => flatten(n as string | { readonly messageText: string; readonly next?: readonly unknown[] })).join("\n")
          : "";
        return rest ? `${msg.messageText}\n${rest}` : msg.messageText;
      };
      const out: EditorDiagnostic[] = [];
      for (const d of [...syn, ...sem]) {
        if (ignored.has(d.code)) continue;
        const startPos = model.getPositionAt(d.start ?? 0);
        const endPos = model.getPositionAt((d.start ?? 0) + (d.length ?? 0));
        const rawMessage = flatten(d.messageText as string | { readonly messageText: string; readonly next?: readonly unknown[] });
        out.push({
          severity: d.category === 0 ? "warning" : "error",
          message: cleanTsHoverText(rawMessage),
          rawMessage,
          startLineNumber: startPos.lineNumber,
          startColumn: startPos.column,
          endLineNumber: endPos.lineNumber,
          endColumn: endPos.column,
          code: String(d.code),
        });
      }
      return out;
    },

    transpileSync(code?: string): string {
      const text = code ?? model.getValue();
      if (text === model.getValue() && cachedEmitVersion === model.getVersionId() && cachedEmitJs) {
        return cachedEmitJs;
      }
      return stripSimpleTs(text);
    },

    async transpileCurrent(): Promise<string> {
      const ver = model.getVersionId();
      const text = model.getValue();
      if (cachedEmitVersion === ver && cachedEmitJs) return cachedEmitJs;
      const emitted = await transpileTs(text, model.uri);
      if (!model.isDisposed() && model.getVersionId() === ver) {
        cachedEmitVersion = ver;
        cachedEmitJs = emitted;
      }
      return emitted;
    },

    getModel(): monaco.editor.ITextModel {
      return model;
    },

    getRawEditor(): monaco.editor.IStandaloneCodeEditor {
      return editor;
    },

    dispose(): void {
      changeSub.dispose();
      markerSub.dispose();
      editor.dispose();
    },
  };
}
