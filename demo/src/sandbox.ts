// Safe sandbox evaluator for the interactive chdf playground:
// - Synchronous zero-network offline compilation (<2 ms) with terminal capture (values/describe/head/collect)
// - Live execution against a chdf Connection with budget guard, client caching, and result normalization
// - Browser-safe synchronous SHA-256 query sealing matching `chdf/seal` byte-for-byte (zero `node:*` imports)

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
  ModelDescription,
  NodePath,
  ParameterOptions,
  Profile,
  QueryBudget,
  QueryProgress,
  ResultColumn,
  ResultMeta,
  SchemaSpec,
  SealedDirectEntry,
  SealedRouteEntry,
  SealedViewEntry,
  SealManifest,
  SealOptions,
  SealOutput,
  SealTarget,
  SourceMapEntry,
  Table,
  ValueList,
  ValuesOptions,
} from "../../spec/contracts.ts";
import { DEFAULT_DISCOVERY_ROWS } from "../../src/cache.ts";
import { typeText } from "../../src/classify.ts";
import { civilDate, instantWire, parseDtype } from "../../src/dtype.ts";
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
  asc,
  build,
  canonicalize,
  catalog as buildCatalog,
  coalesce,
  count,
  createModel,
  cumeDist,
  denseRank,
  desc,
  dictGet,
  exact,
  expr,
  fn,
  fromRequest,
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
  semanticOverlay,
  sql,
  subquery,
  summarize,
  t,
  tableRef,
  toLocal,
  toSource,
  ts,
  validateRequest,
  when,
  where,
  wireParams,
} from "../../src/index.ts";
import { fromArrow, fromCsv, fromJson, fromNdjson, fromRows, fromTsv, toCsv, toJson, toJsonSchema, toNdjson, toTsv } from "../../src/io.ts";
import { catalogTable, icebergS3, icebergS3Expr, r2, r2Expr, s3, s3Expr, s3Tables, s3TablesCatalogDDL, S3_VIRTUAL_COLUMNS } from "../../src/sources.ts";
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
import type { PlanNode } from "../../src/plan.ts";
import { unwrapDtype } from "../../src/result.ts";
import { createSealedHandler, verifyManifest } from "../../src/sealed.ts";
import { quote as quoteIdent, type Compiled } from "../../src/sql.ts";
import {
  annotateCanonicalSource,
  formatCell,
  formatCompiledSummary,
  formatFrameSummary,
  formatSql,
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

// ---- Pure-TS synchronous SHA-256 (FIPS 180-4, zero `node:crypto`) -----------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

let shaEncoder: TextEncoder | undefined;

function sha256Hex(input: string): string {
  const bytes = (shaEncoder ??= new TextEncoder()).encode(input);
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

// ---- Browser-safe `seal()` matching `src/seal.ts` byte-for-byte -------------

const SEAL_TARGETS: readonly SealTarget[] = ["endpoints", "handlers", "views", "direct"];
const FORBIDDEN_SEAL_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const GUARDED_OPTIONAL_RE =
  /\{_chdf_set_[A-Za-z0-9_]+:UInt8\}\s*=\s*1|\(\(\{_chdf_set_[A-Za-z0-9_]+:UInt8\}\s*=\s*0\s+AND\s+\{_chdf_set_/;

const escapeSqlStr = (s: string): string =>
  s.replace(/[\\\t\n\r\0\b\f']/g, (c) => ({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r", "\0": "\\0", "\b": "\\b", "\f": "\\f", "'": "\\'" })[c]!);
const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const escapeCdata = (sqlText: string): string => sqlText.replace(/]]>/g, "]]]]><![CDATA[>");

function containsRawSqlNode(root: unknown): boolean {
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const kind = (cur as { kind?: unknown }).kind;
    if (kind === "raw" || kind === "rawQuery") return true;
    for (const v of Array.isArray(cur) ? cur : Object.values(cur)) todo.push(v);
  }
  return false;
}

function bakedLiteralSql(type: string, value: BoundParam["value"]): string {
  const cleanType = typeText(type);
  if (value === null) return `CAST(NULL AS ${cleanType})`;
  if (/^Array\(Tuple\(/.test(cleanType) && typeof value === "string") {
    return `CAST(${value} AS ${cleanType})`;
  }
  const arrayMatch = /^Array\((.*)\)$/.exec(cleanType);
  if (Array.isArray(value)) {
    const itemType = arrayMatch ? arrayMatch[1]! : cleanType;
    const items = value.map((el) => bakedLiteralSql(itemType, el as BoundParam["value"]));
    return `CAST([${items.join(", ")}] AS ${cleanType})`;
  }
  const s = String(value);
  if (cleanType === "Bool" || cleanType === "Nullable(Bool)") {
    return `CAST(${s === "true" ? "true" : "false"} AS ${cleanType})`;
  }
  const dt64 = /^(?:Nullable\()?DateTime64\((\d)/.exec(cleanType);
  if (dt64) {
    const formatted = instantWire(BigInt(s), Number(dt64[1]));
    return `CAST('${escapeSqlStr(formatted)}' AS ${cleanType})`;
  }
  if (/^(?:Nullable\()?DateTime\b/.test(cleanType)) {
    const formatted = instantWire(BigInt(s), 0);
    return `CAST('${escapeSqlStr(formatted)}' AS ${cleanType})`;
  }
  if (/^(?:Nullable\()?(?:Date|Date32)\)?$/.test(cleanType)) {
    const formatted = civilDate(BigInt(s)).text;
    return `CAST('${escapeSqlStr(formatted)}' AS ${cleanType})`;
  }
  return `CAST('${escapeSqlStr(s)}' AS ${cleanType})`;
}

interface SealRecord {
  readonly alias: string;
  readonly hash: string;
  readonly planHash: string;
  readonly compilerVersion: string;
  readonly sql: string;
  readonly settings: readonly (readonly [string, string])[];
  readonly parameters: readonly {
    readonly name: string;
    readonly type: string;
    readonly required: boolean;
    readonly many?: true;
    readonly options?: string;
  }[];
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  readonly cacheTtlSeconds?: number;
}

function finalizeSealedSql(compiled: Compiled, options: SealOptions) {
  let sqlStr = compiled.sql;
  for (const p of compiled.params) {
    const slot = `{${p.name}:${p.type}}`;
    const literal = bakedLiteralSql(p.type, p.value as BoundParam["value"]);
    sqlStr = sqlStr.replace(new RegExp(escapeRegex(slot), "g"), () => literal);
  }
  const parameters: { name: string; type: string; required: boolean; many?: true }[] = compiled.unbound.map((u) => ({
    name: u.name,
    type: u.type,
    required: u.required,
    ...(u.many ? { many: true as const } : {}),
  }));
  if (compiled.relative.length > 0 && !options.now) {
    const used = new Set(parameters.map((p) => p.name));
    const nowName = !used.has("now") ? "now" : !used.has("as_of") ? "as_of" : "chdf_now";
    let addedNow = false;
    for (const rel of compiled.relative) {
      const slot = `{${rel.name}:${rel.type}}`;
      if (rel.type.startsWith("DateTime")) {
        addedNow = true;
        const replacement =
          rel.back.ns === "0"
            ? `{${nowName}:DateTime64(9, 'UTC')}`
            : `addNanoseconds({${nowName}:DateTime64(9, 'UTC')}, CAST('-${rel.back.ns}' AS Int64))`;
        sqlStr = sqlStr.replace(new RegExp(escapeRegex(slot), "g"), () => replacement);
      } else {
        const pName = `${nowName}_${rel.name.replace(/^_chdf_/, "")}`;
        sqlStr = sqlStr.replace(new RegExp(escapeRegex(slot), "g"), () => `{${pName}:${rel.type}}`);
        parameters.push({ name: pName, type: rel.type, required: true });
      }
    }
    if (addedNow) parameters.push({ name: nowName, type: "DateTime64(9, 'UTC')", required: true });
  }
  return { sql: sqlStr, parameters };
}

function sealedQueryHash(
  sqlStr: string,
  parameters: readonly { readonly name: string; readonly type: string; readonly required: boolean; readonly many?: true }[],
  settings: readonly (readonly [string, string])[],
): string {
  const payload = JSON.stringify({
    sql: sqlStr,
    parameters: parameters.map((p) => ({ name: p.name, type: p.type, required: p.required, ...(p.many ? { many: true } : {}) })),
    settings,
  });
  return sha256Hex(payload);
}

function renderSealArtifact(records: readonly SealRecord[], options: SealOptions): string {
  const target = options.target;
  if (target === "handlers") {
    const rules = records
      .map((r) =>
        [
          "    <rule>",
          `      <url>/q/${r.hash}</url>`,
          "      <methods>POST</methods>",
          "      <handler>",
          "        <type>predefined_query_handler</type>",
          `        <query><![CDATA[${escapeCdata(r.sql)} FORMAT RowBinaryWithNamesAndTypes]]></query>`,
          "      </handler>",
          "    </rule>",
        ].join("\n"),
      )
      .join("\n");
    return [
      "<!--",
      "  Generated by chdf seal --target handlers (spec §12.2).",
      "  WARNING: Removing ClickHouse's default dynamic_query_handler applies port-wide to this listener.",
      "  Keep administrative/internal access on a separate port or interface.",
      "-->",
      "<clickhouse>",
      "  <http_handlers>",
      rules,
      "  </http_handlers>",
      "</clickhouse>",
      "",
    ].join("\n");
  }
  if (target === "views") {
    const db = options.viewDatabase ?? "chdf_views";
    const reader = options.readerRole ?? "chdf_reader";
    const definerClause = options.viewDefiner ? `DEFINER = ${quoteIdent(options.viewDefiner)} ` : "";
    const statements = records
      .map((r) =>
        [
          `-- alias: ${r.alias} | planHash: ${r.planHash}`,
          `CREATE OR REPLACE VIEW ${quoteIdent(db)}.${quoteIdent(`q_${r.hash}`)} ${definerClause}SQL SECURITY DEFINER AS`,
          `${r.sql};`,
          `GRANT SELECT ON ${quoteIdent(db)}.${quoteIdent(`q_${r.hash}`)} TO ${quoteIdent(reader)};`,
        ].join("\n"),
      )
      .join("\n\n");
    return [
      "-- Generated by chdf seal --target views (spec §12.2).",
      "-- Note: parameterized views lock SCOPE only; readers can still compose SQL over granted views.",
      "-- Pair the reader role with a restrictive settings profile and quota:",
      `--   CREATE SETTINGS PROFILE IF NOT EXISTS chdf_sealed_readonly SETTINGS readonly = 1, max_rows_to_read = 10000000, read_overflow_mode = 'throw', max_execution_time = 30;`,
      `CREATE DATABASE IF NOT EXISTS ${quoteIdent(db)};`,
      "",
      statements,
      "",
    ].join("\n");
  }
  if (target === "endpoints") {
    return `${JSON.stringify(
      records.map((r) => ({
        hash: r.hash,
        alias: r.alias,
        route: `/q/${r.hash}`,
        format: "RowBinaryWithNamesAndTypes",
        sql: r.sql,
        parameters: r.parameters,
        settings: r.settings,
      })),
      null,
      2,
    )}\n`;
  }
  return [
    "-- Generated by chdf seal --target direct (spec §12.2).",
    "-- Note: `direct` locks neither query shape nor scope; intended for development and intranet deployments.",
    "-- Verify changeable_in_readonly settings are permitted on the target profile:",
    "--   SELECT name, value, readonly FROM system.settings WHERE name IN ('framing_output_format', 'output_format_arrow_compression_method', 'enable_http_compression', 'use_query_cache', 'log_comment');",
    "CREATE SETTINGS PROFILE IF NOT EXISTS chdf_direct_readonly SETTINGS",
    "  readonly = 1,",
    "  max_rows_to_read = 10000000,",
    "  read_overflow_mode = 'throw',",
    "  max_execution_time = 30,",
    "  timeout_overflow_mode = 'throw';",
    "",
  ].join("\n");
}

type SealableQuery = AnyFrame | ((cat: Catalog) => AnyFrame);

/** Browser-safe `seal()` implementation producing byte-for-byte identical output to `chdf/seal`. */
export function seal(queries: Readonly<Record<string, SealableQuery>>, options: SealOptions): SealOutput {
  if (!options || typeof options.target !== "string" || !SEAL_TARGETS.includes(options.target)) {
    fail("E-TYPE", `seal() requires target: ${SEAL_TARGETS.join(" | ")}.`);
  }
  const singleTarget = options.target;
  if (!queries || typeof queries !== "object" || Array.isArray(queries)) {
    fail("E-TYPE", "seal() takes a record of named frames or factory functions.");
  }
  const cat = options.catalog ?? (options.snapshot ? (buildCatalog(options.snapshot as CatalogSnapshot) as Catalog) : undefined);
  const warnings: string[] = [];
  if (singleTarget === "direct" && options.publicOrigin) {
    warnings.push("Target `direct` locks neither query shape nor scope and is unsafe on a public browser origin (§12.2); use `handlers` or `endpoints`.");
  }

  const compileOne = (
    alias: string,
    rawFrame: SealableQuery,
    paramOptionHashes?: ReadonlyMap<string, string>,
  ): SealRecord => {
    const resolved =
      typeof rawFrame === "function"
        ? cat
          ? rawFrame(cat)
          : fail("E-TYPE", `Query ${JSON.stringify(alias)} is a factory function, so seal() requires { snapshot } or { catalog }.`)
        : rawFrame;
    if (!(resolved instanceof Fr)) fail("E-TYPE", `Query ${JSON.stringify(alias)} must be a Frame.`);
    const plan = resolved.toIR();
    if (!options.allowRaw && containsRawSqlNode(plan.root)) {
      fail("E-IR", `Sealed query ${JSON.stringify(alias)} contains raw SQL, which seal() refuses unless allowRaw: true (§12.2).`);
    }
    const compiled = resolved.sql(options.now ? { now: options.now } : {});
    if ((options.target === "views" || options.target === "handlers") && GUARDED_OPTIONAL_RE.test(compiled.sql)) {
      notYet(`Sealing a guarded optional-parameter disjunction (${alias}) for ${options.target} (decision 0032)`);
    }
    const { sql: finalSql, parameters: baseParams } = finalizeSealedSql(compiled, options);
    const hash = sealedQueryHash(finalSql, baseParams, compiled.settings);
    const parameters = baseParams.map((p) => {
      const optHash = paramOptionHashes?.get(p.name);
      return Object.freeze({ ...p, ...(optHash ? { options: optHash } : {}) });
    });
    const columns = resolved.cols.map((c) =>
      Object.freeze({
        name: c.name,
        type: c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text,
      }),
    );
    const cacheTtlSeconds = plan.quantize?.ns
      ? Math.max(1, Number(BigInt(plan.quantize.ns) / 1_000_000_000n))
      : undefined;
    return {
      alias,
      hash,
      planHash: compiled.planHash,
      compilerVersion: compiled.compilerVersion,
      sql: finalSql,
      settings: compiled.settings,
      parameters: Object.freeze(parameters),
      columns: Object.freeze(columns),
      ...(cacheTtlSeconds !== undefined ? { cacheTtlSeconds } : {}),
    };
  };

  const recordsByHash = new Map<string, number>();
  const userHashes = new Map<string, string>();
  const orderedRecords: SealRecord[] = [];
  const register = (rec: SealRecord, isUserQuery: boolean): void => {
    const existingIdx = recordsByHash.get(rec.hash);
    if (existingIdx === undefined) {
      recordsByHash.set(rec.hash, orderedRecords.length);
      orderedRecords.push(rec);
      if (isUserQuery) userHashes.set(rec.hash, rec.alias);
      return;
    }
    if (!isUserQuery) return;
    const prevUser = userHashes.get(rec.hash);
    if (prevUser !== undefined) {
      fail("E-IR", `Sealed queries ${JSON.stringify(prevUser)} and ${JSON.stringify(rec.alias)} compile to identical hash ${rec.hash}; export a single alias.`);
    }
    orderedRecords[existingIdx] = rec;
    userHashes.set(rec.hash, rec.alias);
  };

  const optionHashesByQuery = new Map<string, Map<string, string>>();
  if (options.parameterOptions) {
    for (const [qAlias, paramMap] of Object.entries(options.parameterOptions as ParameterOptions)) {
      if (FORBIDDEN_SEAL_KEYS.has(qAlias)) fail("E-IR", `Forbidden key ${JSON.stringify(qAlias)} in parameterOptions.`);
      if (!(qAlias in queries)) fail("E-NAME", `parameterOptions names unknown query ${JSON.stringify(qAlias)}.`);
      const map = new Map<string, string>();
      for (const [pName, optFrame] of Object.entries(paramMap)) {
        if (FORBIDDEN_SEAL_KEYS.has(pName)) fail("E-IR", `Forbidden parameter key ${JSON.stringify(pName)} in parameterOptions.`);
        const optRec = compileOne(`${qAlias}__options__${pName}`, optFrame);
        if ((options.target === "endpoints" || options.target === "handlers") && !options.acknowledgeCountDisclosure) {
          if (optRec.columns.some((c) => c.name === "count")) {
            warnings.push(
              `Options query for ${qAlias}.${pName} exposes a \`count\` column on public target ${options.target} (§12.2): prefer distinctValues() to avoid disclosing volume distributions.`,
            );
          }
        }
        register(optRec, false);
        map.set(pName, optRec.hash);
      }
      optionHashesByQuery.set(qAlias, map);
    }
  }

  const queryNames = Object.keys(queries).sort();
  if (!queryNames.length) fail("E-TYPE", "seal() requires at least one query.");
  for (const alias of queryNames) {
    if (FORBIDDEN_SEAL_KEYS.has(alias)) fail("E-IR", `Forbidden query alias ${JSON.stringify(alias)}.`);
    register(compileOne(alias, queries[alias]!, optionHashesByQuery.get(alias)), true);
  }

  const viewDb = options.viewDatabase ?? "chdf_views";
  const manifestEntries = orderedRecords.map((r) => {
    const base = {
      hash: r.hash,
      planHash: r.planHash,
      alias: r.alias,
      compilerVersion: r.compilerVersion,
      parameters: r.parameters,
      columns: r.columns,
      ...(r.cacheTtlSeconds !== undefined ? { cacheTtlSeconds: r.cacheTtlSeconds } : {}),
    };
    if (options.target === "endpoints" || options.target === "handlers") {
      return { ...base, route: `/q/${r.hash}` } as SealedRouteEntry;
    }
    if (options.target === "views") {
      return { ...base, view: { database: viewDb, name: `q_${r.hash}` } } as SealedViewEntry;
    }
    return { ...base, sql: r.sql, settings: r.settings } as SealedDirectEntry;
  });

  const manifest = verifyManifest({
    sealVersion: "1.0",
    target: options.target,
    queries: manifestEntries,
  }) as SealManifest;

  const serverArtifact = renderSealArtifact(orderedRecords, options);
  return Object.freeze({ manifest, serverArtifact, warnings: Object.freeze(warnings) });
}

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

const SHADOWED_GLOBALS = [
  "window",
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
    ["toNdjson", toNdjson],
    ["createModel", createModelWrapped],
    ["defineModel", createModelWrapped],
    ["summarize", summarize],
    ["rollup", rollup],
    ["validateRequest", validateRequest],
    ["fromRequest", fromRequest],
    ["semanticOverlay", semanticOverlay],
    ["seal", seal],
    ["createSealedHandler", createSealedHandler],
    ["ago", ago],
    ["now", now],
    ["rowNumber", rowNumber],
    ["rank", rank],
    ["denseRank", denseRank],
    ["ntile", ntile],
    ["percentRank", percentRank],
    ["cumeDist", cumeDist],
    ["nthValue", nthValue],
    ["coalesce", coalesce],
    ["greatest", greatest],
    ["least", least],
    ["subquery", subquery],
    ["fn", fn],
    ["aggFn", aggFn],
    ["sql", sql],
    ["tableRef", tableRef],
    ["s3", s3],
    ["r2", r2],
    ["s3Tables", s3Tables],
    ["catalogTable", catalogTable],
    ["icebergS3", icebergS3],
    ["s3TablesCatalogDDL", s3TablesCatalogDDL],
    ["s3Expr", s3Expr],
    ["r2Expr", r2Expr],
    ["icebergS3Expr", icebergS3Expr],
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
    const { names, values } = buildSandboxBindings(wrappedDb, offlineConnProxy, (descObj) => {
      capturedModels.push(descObj);
    });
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
        case "head":
        case "show": {
          const n = args[0] === undefined ? 10 : Number(args[0]);
          const limited = Number.isSafeInteger(n) && n >= 0 ? baseFr.limit(n + 1) : baseFr;
          return withModels(compileFrameDetails(limited, catalogInfo, catalogVersion, action, startMs, boundParams));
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
          return withModels(compileFrameDetails(baseFr.limit(1), catalogInfo, catalogVersion, action, startMs, boundParams));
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
      if (name === "head" || name === "show" || name === "scalar") {
        const a0 = args[0];
        const uOpts = args[1] as ExecOptions | undefined;
        return fnMethod.call(execFrame, a0, mergeExecOpts(uOpts, cacheActive));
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

    const { names, values } = buildSandboxBindings(proxiedDb, proxiedConn);
    const runner = new AsyncFunction(...names, `"use strict";\n${body}`);
    let result: unknown = await runner(...values);

    // If user returned a lazy Frame, execute it via collect() with budget + optional cache
    if (result instanceof Fr) {
      const { execFrame, cacheActive } = prepareFrame(result);
      const execOpts = mergeExecOpts(undefined, cacheActive);
      result = await (execFrame as unknown as AnyFrame).collect(execOpts);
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
    now,
    when,
    dictGet,
    law,
    expr,
    where,
    rowNumber,
    rank,
    denseRank,
    ntile,
    percentRank,
    cumeDist,
    nthValue,
    coalesce,
    greatest,
    least,
    subquery,
    fn,
    aggFn,
    sql,
    tableRef,
    s3,
    r2,
    s3Tables,
    catalogTable,
    icebergS3,
    s3TablesCatalogDDL,
    s3Expr,
    r2Expr,
    icebergS3Expr,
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
    toNdjson,
    createModel,
    defineModel: createModel,
    summarize,
    rollup,
    validateRequest,
    fromRequest,
    semanticOverlay,
    toSource,
    parseSource,
    seal,
    createSealedHandler,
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
