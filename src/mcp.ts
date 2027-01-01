// Guardrailed Model Context Protocol (MCP) server & LLM function-calling adapters
// (`@chdf/chdf/mcp`; spec §3.2, §4.4, §12.2; L8, L10, L11, L12, L13; decision 0237).
//
// Zero runtime dependencies, zero `node:*` imports, and zero Arrow/Flechette imports.
// Works identically in Node.js, Deno, Bun, Cloudflare Workers, and browsers.

import type {
  BindValue,
  Catalog,
  CatalogInfo,
  CatalogSnapshot,
  CompiledQuery,
  Connection,
  CorsOptions,
  CustomDocs,
  EndpointSpecInput,
  Estimate,
  Frame,
  FrameInfo,
  JsonSchemaObject,
  ModelDescription,
  Profile,
  RequestPolicy,
  SealedCall,
  SealedClient,
  SealedEntry,
  SealManifest,
  SealManifestInput,
  SemanticModel,
  Table,
  VerifyManifestOptions,
} from "../spec/contracts.ts";
import { catalog as buildCatalog } from "./catalog.ts";
import { connectionTransport } from "./connect.ts";
import { parseDtype } from "./dtype.ts";
import { ChdfError, fail } from "./errors.ts";
import { count, descSpec } from "./expr.ts";
import { guide, lookupDoc, searchDocs } from "./guide.ts";
import { concatBytes, randomQueryId } from "./http-wire.ts";
import { semanticModelToJsonSchema } from "./jsonschema.ts";
import { loadPlan } from "./load.ts";
import { fromRequest, safeValidateRequest } from "./model.ts";
import { decodeRowBinaryRaw } from "./rowbinary.ts";
import { bindSealedParams, createSealedClient, verifyManifest } from "./sealed.ts";

// ---- Public Types ------------------------------------------------------------------------------

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: JsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: JsonRpcError;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpToolContent {
  readonly type: "text";
  readonly text: string;
}

export interface McpToolResult {
  readonly content: readonly McpToolContent[];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: true;
}

export interface McpResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpResourceContent {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text: string;
}

export type McpSealedExecutor = (
  entry: SealedEntry,
  params: Readonly<Record<string, BindValue>>,
  call: SealedCall,
) => Promise<Table | readonly Record<string, unknown>[]>;

export interface McpServerOptions {
  readonly name?: string;
  readonly version?: string;
  readonly protocolVersion?: string;
  readonly conn?: Connection<any, any>;
  readonly catalog?: Catalog<any, any> | CatalogSnapshot;
  readonly model?: SemanticModel<any, any>;
  readonly models?: Readonly<Record<string, SemanticModel<any, any>>>;
  readonly manifest?: SealManifest | SealManifestInput | readonly EndpointSpecInput[];
  readonly verifyManifest?: VerifyManifestOptions;
  readonly sealedClient?: SealedClient<any>;
  readonly sealedUrl?: string;
  readonly sealedFetch?: typeof globalThis.fetch;
  readonly sealedExecutor?: McpSealedExecutor;
  readonly policy?: RequestPolicy;
  /** Disabled by default (`false`). Enables `query_safe_plan` executing canonical IR in `mode: "safe"`. */
  readonly allowSafePlans?: boolean;
  /** Server SQL function allow-list passed to `loadPlan(..., { mode: "safe", allowFunctions })` (default `[]`). */
  readonly allowFunctions?: readonly string[];
  /** Reject `query_semantic_model` and `query_safe_plan` queries that fail `checkCausal()` (`E-LAW`). */
  readonly requireCausal?: boolean;
  /** Pre-execution `estimate()` circuit breaker for scanned MergeTree rows. */
  readonly maxScanRows?: number | bigint;
  /** Pre-execution `estimate()` circuit breaker for scanned bytes (when reported) and server budget. */
  readonly maxScanBytes?: number | bigint;
  /** Hard row cap across `sample_column_values`, `query_semantic_model`, `query_safe_plan`, and `run_sealed_query` (default `100`). */
  readonly maxRows?: number;
  /** Optional explicit result-row cap override (falls back to `maxRows ?? 100`). */
  readonly maxResultRows?: number;
  /** Column names (`"col"` or `"db.table.col"`) redacted from samples, profiles, and query results. */
  readonly redactColumns?: readonly string[];
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  readonly now?: () => string;
  readonly table?: string;
  readonly extraDocs?: CustomDocs;
}

export interface McpServer {
  readonly handleMessage: (message: unknown) => Promise<JsonRpcResponse | null>;
  readonly listTools: () => readonly McpToolDefinition[];
  readonly callTool: (name: string, args?: unknown) => Promise<McpToolResult>;
  readonly listResources: () => readonly McpResource[];
  readonly readResource: (uri: string) => McpResourceContent;
}

export interface McpStdioInputLike {
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
  getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export interface McpStdioOutputLike {
  write?: (chunk: string | Uint8Array) => unknown;
  getWriter?: () => WritableStreamDefaultWriter<Uint8Array>;
}

export interface McpStdioOptions extends McpServerOptions {
  readonly input?: McpStdioInputLike;
  readonly output?: McpStdioOutputLike;
  readonly signal?: AbortSignal;
}

export interface McpHandlerOptions extends McpServerOptions {
  /** Optional URL pathname prefix (e.g. `"/mcp"`). Returns `404` for non-matching paths. */
  readonly path?: string;
  /** Enable CORS headers and `OPTIONS` preflight handling. */
  readonly cors?: boolean | CorsOptions;
  /** Maximum accepted HTTP request body size in bytes (default `1_048_576`). */
  readonly maxBodyBytes?: number;
  /** Optional request authorization hook; returning a `Response` short-circuits the request. */
  readonly authorize?: (request: Request) => Promise<void | Response> | void | Response;
}

export type LlmProvider = "openai" | "anthropic" | "gemini";

export interface LlmToolsOptions {
  readonly provider?: LlmProvider;
  readonly policy?: RequestPolicy;
  readonly table?: string;
  readonly tools?: readonly string[];
  readonly allowSafePlans?: boolean;
}

export interface OpenAiToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

export interface AnthropicToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly input_schema: Record<string, unknown>;
}

export interface GeminiToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export type LlmToolDefinition = OpenAiToolDefinition | AnthropicToolDefinition | GeminiToolDefinition;

export interface LlmToolCall {
  readonly id?: string;
  readonly type?: "function";
  readonly name?: string;
  readonly arguments?: Record<string, unknown> | string;
  readonly input?: Record<string, unknown>;
  readonly args?: Record<string, unknown>;
  readonly function?: {
    readonly name: string;
    readonly arguments?: Record<string, unknown> | string;
  };
}

export interface LlmToolCallExecutionResult {
  readonly ok: boolean;
  readonly name: string;
  readonly id?: string;
  readonly data?: Record<string, unknown>;
  readonly error?: { readonly code: string; readonly message: string; readonly [k: string]: unknown };
  readonly result: McpToolResult;
}

// ---- Constants & Low-Level Helpers -------------------------------------------------------------

const DEFAULT_SERVER_NAME = "chdf-mcp";
const DEFAULT_SERVER_VERSION = "0.4.0-beta.1";
const SUPPORTED_PROTOCOLS = ["2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL = SUPPORTED_PROTOCOLS[0];
const DEFAULT_MAX_ROWS = 100;
const DEFAULT_SAMPLE_LIMIT = 20;
const DEFAULT_MAX_COLUMNS = 50;
const HARD_MAX_COLUMNS = 200;
const DEFAULT_GUIDE_LIMIT = 15;
const HARD_MAX_GUIDE_LIMIT = 50;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const SAFE_MIN_BIGINT = -9_007_199_254_740_991n;
const SAFE_MAX_BIGINT = 9_007_199_254_740_991n;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HTTP_METHOD_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const DEFAULT_CORS_ALLOW_METHODS = ["POST", "OPTIONS"] as const;
const DEFAULT_CORS_ALLOW_HEADERS = ["Content-Type", "Authorization", "Accept", "Mcp-Session-Id"] as const;
const DEFAULT_CORS_EXPOSE_HEADERS = ["Mcp-Session-Id"] as const;

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || Object.getPrototypeOf(proto) === null;
};

function assertNoForbiddenKeys(root: unknown, what: string, maxNodes = 4096): void {
  const stack: unknown[] = [root];
  let count = 0;
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object") continue;
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (++count > maxNodes) fail("E-IR", `${what} exceeds maximum allowed nesting/size (L13).`);
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i]);
      continue;
    }
    const keys = Object.keys(cur);
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k)) {
        fail("E-IR", `Forbidden key ${JSON.stringify(k)} in ${what} (L11).`);
      }
      const desc = Object.getOwnPropertyDescriptor(cur, k);
      if (!desc || !("value" in desc)) {
        fail("E-IR", `Non-data property ${JSON.stringify(k)} in ${what} (L11).`);
      }
      if (desc.value !== null && typeof desc.value === "object") stack.push(desc.value);
    }
  }
}

function isSemanticModelLike(v: unknown): v is SemanticModel<any, any> {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    typeof (v as Record<string, unknown>)["describe"] === "function" &&
    typeof (v as Record<string, unknown>)["safeValidateRequest"] === "function" &&
    typeof (v as Record<string, unknown>)["request"] === "function"
  );
}

function isManifestLike(v: unknown): v is SealManifestInput {
  return (
    isPlain(v) &&
    typeof v["sealVersion"] === "string" &&
    Array.isArray(v["queries"])
  );
}

function isCatalogLike(v: unknown): v is Catalog<any, any> {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as Record<string, unknown>)["info"] === "function" &&
    typeof (v as Record<string, unknown>)["db"] === "object" &&
    (v as Record<string, unknown>)["db"] !== null
  );
}

function isSnapshotLike(v: unknown): v is CatalogSnapshot {
  return (
    isPlain(v) &&
    Array.isArray(v["tables"]) &&
    typeof v["snapshotVersion"] === "string"
  );
}

function toJsonSafe(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") {
    return value >= SAFE_MIN_BIGINT && value <= SAFE_MAX_BIGINT ? Number(value) : value.toString();
  }
  if (typeof value !== "object") return String(value);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return Array.from(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (value instanceof Map) {
      const obj: Record<string, unknown> = {};
      for (const [k, v] of value.entries()) obj[String(k)] = toJsonSafe(v, seen);
      return obj;
    }
    if (value instanceof Set) {
      return Array.from(value, (v) => toJsonSafe(v, seen));
    }
    if (Array.isArray(value)) {
      return value.map((item) => toJsonSafe(item, seen));
    }
    const rec = value as Record<string, unknown>;
    if ("text" in rec && typeof rec["text"] === "string" && ("__chdf" in rec || "kind" in rec)) {
      return rec["text"];
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const v = rec[key];
      if (v !== undefined) out[key] = toJsonSafe(v, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function serializeTableRows(table: unknown): {
  readonly rows: Record<string, unknown>[];
  readonly columns: readonly { readonly name: string; readonly type: string }[];
} {
  if (Array.isArray(table)) {
    const rows = table.map((r) => (isPlain(r) ? (toJsonSafe(r) as Record<string, unknown>) : { value: toJsonSafe(r) }));
    const colNames = rows.length > 0 ? Object.keys(rows[0]!) : [];
    return {
      rows,
      columns: colNames.map((name) => ({ name, type: "Unknown" })),
    };
  }
  const tbl = table as Table;
  const rawRows =
    typeof tbl.toSerializableRows === "function"
      ? tbl.toSerializableRows({ bigintAsString: "unsafe" })
      : typeof tbl.toObjects === "function"
        ? tbl.toObjects()
        : [];
  const rows = rawRows.map((r) => toJsonSafe(r) as Record<string, unknown>);
  const columns = Array.isArray(tbl.columns)
    ? tbl.columns.map((c) => ({ name: String(c.name), type: String(c.typeText) }))
    : [];
  return { rows, columns };
}

function parsePositiveIntOption(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    fail("E-TYPE", `${what} must be a positive integer, got ${String(value)}.`);
  }
  return value;
}

function parseNonNegLimitBigInt(value: unknown, what: string): bigint | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "bigint") {
    if (value < 0n) fail("E-TYPE", `${what} must be non-negative.`);
    return value;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  fail("E-TYPE", `${what} must be a non-negative integer or bigint, got ${String(value)}.`);
}

function tableAllowed(allowTables: readonly string[] | undefined, database: string, table: string): boolean {
  if (!allowTables) return true;
  const full = `${database}.${table}`;
  return allowTables.some((entry) => (entry.includes(".") ? entry === full : entry === table));
}

function resolveCatalogDbTable(
  dbMap: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  rawTable: string,
): { readonly database: string; readonly table: string; readonly handle: unknown } {
  if (typeof rawTable !== "string" || !rawTable.trim()) {
    fail("E-TYPE", "table must be a non-empty string.");
  }
  const clean = rawTable.trim();
  const dot = clean.indexOf(".");
  if (dot >= 0) {
    const database = clean.slice(0, dot);
    const table = clean.slice(dot + 1);
    const handle = dbMap[database]?.[table];
    if (!handle || FORBIDDEN_KEYS.has(database) || FORBIDDEN_KEYS.has(table)) {
      fail("E-NAME", `Table ${JSON.stringify(clean)} was not found in the catalog.`);
    }
    return { database, table, handle };
  }
  const matches: { database: string; table: string; handle: unknown }[] = [];
  for (const [database, tables] of Object.entries(dbMap)) {
    if (FORBIDDEN_KEYS.has(database) || !tables || typeof tables !== "object") continue;
    if (Object.hasOwn(tables, clean)) {
      matches.push({ database, table: clean, handle: tables[clean] });
    }
  }
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    fail("E-NAME", `Table ${JSON.stringify(clean)} is ambiguous across databases: ${matches.map((m) => `${m.database}.${m.table}`).join(", ")}.`, {
      suggestion: `Qualify the table name as <database>.${clean}.`,
    });
  }
  fail("E-NAME", `Table ${JSON.stringify(clean)} was not found in the catalog.`);
}

function formatErrorPayload(err: unknown): Record<string, unknown> {
  if (err instanceof ChdfError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.suggestion ? { suggestion: err.suggestion } : {}),
      ...(err.estimate !== undefined ? { estimate: toJsonSafe(err.estimate) } : {}),
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return { code: "E-INTERNAL", message: msg };
}

function makeToolSuccess(payload: Record<string, unknown>): McpToolResult {
  const safe = toJsonSafe(payload) as Record<string, unknown>;
  return {
    content: [{ type: "text", text: JSON.stringify(safe) }],
    structuredContent: safe,
  };
}

function makeToolError(payload: Record<string, unknown>): McpToolResult {
  const safe = toJsonSafe(payload) as Record<string, unknown>;
  return {
    content: [{ type: "text", text: JSON.stringify(safe) }],
    structuredContent: safe,
    isError: true,
  };
}

function assertPlanTablesAllowed(plan: { readonly root: unknown }, allowTables: readonly string[] | undefined): void {
  if (!allowTables) return;
  const stack: unknown[] = [plan.root];
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object") continue;
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i]);
      continue;
    }
    const node = cur as Record<string, unknown>;
    if (node.kind === "scan") {
      const db = String(node["database"] ?? "");
      const tbl = String(node["table"] ?? "");
      if (!tableAllowed(allowTables, db, tbl)) {
        fail("E-ROLE", `Table "${db}.${tbl}" is not permitted by policy.allowTables.`, {
          suggestion: `Allowed tables: ${allowTables.join(", ")}.`,
        });
      }
    } else if (node.kind === "view") {
      const db = String(node["database"] ?? "");
      const name = String(node["name"] ?? "");
      if (!tableAllowed(allowTables, db, name)) {
        fail("E-ROLE", `View "${db}.${name}" is not permitted by policy.allowTables.`, {
          suggestion: `Allowed tables: ${allowTables.join(", ")}.`,
        });
      }
    } else if (node.kind === "rawQuery" || node.kind === "inline") {
      fail("E-IR", `Plan node kind ${JSON.stringify(node.kind)} is forbidden when policy.allowTables is configured.`);
    }
    for (const v of Object.values(node)) {
      if (v !== null && typeof v === "object") stack.push(v);
    }
  }
}

function normalizeGeminiSchema(node: unknown): unknown {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((item) => normalizeGeminiSchema(item));
  const rec = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if ("const" in rec) {
    out["enum"] = [rec["const"]];
    if (typeof rec["const"] === "string") out["type"] = "string";
    else if (typeof rec["const"] === "number") out["type"] = Number.isInteger(rec["const"]) ? "integer" : "number";
    else if (typeof rec["const"] === "boolean") out["type"] = "boolean";
  }
  for (const [k, v] of Object.entries(rec)) {
    if (k === "$schema" || k === "additionalProperties" || k === "$defs" || k === "const") continue;
    if (k === "type" && Array.isArray(v)) {
      const nonNull = v.filter((t) => t !== "null");
      const hasNull = v.includes("null");
      if (nonNull.length === 1 && typeof nonNull[0] === "string") {
        out["type"] = nonNull[0];
        if (hasNull) out["nullable"] = true;
      } else {
        out["type"] = nonNull[0] ?? "string";
        if (hasNull) out["nullable"] = true;
      }
      continue;
    }
    if (k === "properties" && isPlain(v)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = normalizeGeminiSchema(pv);
      }
      out["properties"] = props;
      continue;
    }
    if (k === "items") {
      out["items"] = normalizeGeminiSchema(v);
      continue;
    }
    if (k === "anyOf" || k === "oneOf" || k === "allOf") {
      if (Array.isArray(v)) {
        const nonNull = v.filter((branch) => !(isPlain(branch) && branch["type"] === "null"));
        const hasNull = nonNull.length < v.length;
        if (nonNull.length === 1) {
          const single = normalizeGeminiSchema(nonNull[0]) as Record<string, unknown>;
          Object.assign(out, single);
          if (hasNull) out["nullable"] = true;
        } else {
          out[k] = v.map((branch) => normalizeGeminiSchema(branch));
        }
      }
      continue;
    }
    out[k] = normalizeGeminiSchema(v);
  }
  return out;
}

function formatToolForProvider(def: McpToolDefinition, provider: LlmProvider): LlmToolDefinition {
  if (provider === "anthropic") {
    return {
      name: def.name,
      description: def.description,
      input_schema: def.inputSchema,
    };
  }
  if (provider === "gemini") {
    return {
      name: def.name,
      description: def.description,
      parameters: normalizeGeminiSchema(def.inputSchema) as Record<string, unknown>,
    };
  }
  return {
    type: "function",
    function: {
      name: def.name,
      description: def.description,
      parameters: def.inputSchema,
    },
  };
}

function buildEffectivePolicy(policy: RequestPolicy | undefined, maxRows: number): RequestPolicy {
  const effectiveMaxLimit = Math.min(policy?.maxLimit ?? maxRows, maxRows);
  return Object.freeze({
    ...(policy ?? {}),
    maxLimit: effectiveMaxLimit,
  });
}

function buildBudget(
  maxScanRows: bigint | undefined,
  maxScanBytes: bigint | undefined,
  maxResultRows: number,
): Record<string, number> {
  const budget: Record<string, number> = { maxResultRows };
  if (maxScanRows !== undefined && maxScanRows > 0n && maxScanRows <= SAFE_MAX_BIGINT) {
    budget["maxScanRows"] = Number(maxScanRows);
  }
  if (maxScanBytes !== undefined && maxScanBytes > 0n && maxScanBytes <= SAFE_MAX_BIGINT) {
    budget["maxScanBytes"] = Number(maxScanBytes);
  }
  return budget;
}

function checkScanCircuitBreaker(
  estimate: Estimate & { readonly bytes?: bigint | number; readonly compressedBytes?: bigint | number },
  maxScanRows: bigint | undefined,
  maxScanBytes: bigint | undefined,
): void {
  if (maxScanRows !== undefined && estimate.rows > maxScanRows) {
    throw new ChdfError(
      "E-BUDGET",
      `Estimated scan of ${estimate.rows} rows exceeds maxScanRows (${maxScanRows}).`,
      {
        estimate,
        suggestion: "Add filters on sorting-key columns, narrow the time window, or raise maxScanRows.",
      },
    );
  }
  if (maxScanBytes !== undefined) {
    const rawBytes = estimate.bytes ?? estimate.compressedBytes;
    if (rawBytes !== undefined) {
      const estBytes = typeof rawBytes === "bigint" ? rawBytes : BigInt(Math.ceil(rawBytes));
      if (estBytes > maxScanBytes) {
        throw new ChdfError(
          "E-BUDGET",
          `Estimated scan of ${estBytes} bytes exceeds maxScanBytes (${maxScanBytes}).`,
          {
            estimate,
            suggestion: "Select fewer columns, narrow the time window, or raise maxScanBytes.",
          },
        );
      }
    }
  }
}

// ---- Tool Schema Definitions -------------------------------------------------------------------

function buildToolDefinitions(ctx: {
  readonly hasModels: boolean;
  readonly modelNames: readonly string[];
  readonly allowSafePlans: boolean;
  readonly hasManifest: boolean;
  readonly sealedAliases: readonly string[];
  readonly maxRows: number;
  readonly defaultModelSchema?: JsonSchemaObject;
}): McpToolDefinition[] {
  const defs: McpToolDefinition[] = [
    {
      name: "list_tables",
      description: "List catalog tables, views, semantic models, column counts, roles, sorting keys, and comments.",
      inputSchema: {
        type: "object",
        properties: {
          database: { type: "string", description: "Optional database name filter." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "describe_table",
      description: "Describe a table's columns, ClickHouse types, semantic roles, keys, comments, and semantic measures/dimensions/relations.",
      inputSchema: {
        type: "object",
        properties: {
          table: { type: "string", description: "Table name (`db.table` or unambiguous bare `table`)." },
          model: { type: "string", description: "Optional semantic model name when multiple models are registered." },
        },
        required: ["table"],
        additionalProperties: false,
      },
    },
    {
      name: "sample_column_values",
      description: "Fetch bounded top-K distinct values for a single table column via an L8-safe parameterized Frame query.",
      inputSchema: {
        type: "object",
        properties: {
          table: { type: "string", description: "Table name (`db.table` or unambiguous bare `table`)." },
          column: { type: "string", description: "Column name to sample." },
          limit: { type: "integer", minimum: 1, maximum: ctx.maxRows, description: `Maximum distinct values (capped at ${ctx.maxRows}).` },
          search: { type: "string", description: "Optional case-insensitive substring filter (String/Enum columns only)." },
        },
        required: ["table", "column"],
        additionalProperties: false,
      },
    },
    {
      name: "profile_table",
      description: "Compute bounded column profiling statistics (null counts, approx distinct counts, min/max, mean, top values) while omitting redacted columns.",
      inputSchema: {
        type: "object",
        properties: {
          table: { type: "string", description: "Table name (`db.table` or unambiguous bare `table`)." },
          columns: {
            type: "array",
            items: { type: "string" },
            description: "Optional subset of columns to profile.",
          },
          maxColumns: {
            type: "integer",
            minimum: 1,
            maximum: HARD_MAX_COLUMNS,
            description: `Maximum number of columns to profile (default ${DEFAULT_MAX_COLUMNS}).`,
          },
        },
        required: ["table"],
        additionalProperties: false,
      },
    },
    {
      name: "search_chdf_guide",
      description: "Search or look up plain-English documentation for chdf verbs, operators, built-ins, helpers, and domain packs.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keyword search across chdf documentation." },
          name: { type: "string", description: "Exact, qualified, or wildcard symbol lookup (e.g. `wavg`, `Frame.filter`, `ts.*`)." },
          limit: { type: "integer", minimum: 1, maximum: HARD_MAX_GUIDE_LIMIT, description: `Maximum results (default ${DEFAULT_GUIDE_LIMIT}).` },
        },
        additionalProperties: false,
      },
    },
  ];

  if (ctx.hasModels) {
    const requestSchema: Record<string, unknown> = ctx.defaultModelSchema
      ? (toJsonSafe(ctx.defaultModelSchema) as Record<string, unknown>)
      : { type: "object", description: "AnalyticalRequest JSON object." };
    const props: Record<string, unknown> = {
      request: requestSchema,
    };
    if (ctx.modelNames.length > 1) {
      props["model"] = { type: "string", enum: [...ctx.modelNames], description: "Registered semantic model name." };
    } else {
      props["model"] = { type: "string", description: "Optional semantic model name." };
    }
    defs.push({
      name: "query_semantic_model",
      description:
        "Validate and execute a declarative AnalyticalRequest against a chdf semantic model with RequestPolicy, optional causality enforcement, and pre-execution scan budgets.",
      inputSchema: {
        type: "object",
        properties: props,
        required: ["request"],
        additionalProperties: false,
      },
    });
  }

  if (ctx.allowSafePlans) {
    defs.push({
      name: "query_safe_plan",
      description:
        "Validate and execute a canonical chdf IR Plan strictly in safe mode (no raw SQL or disallowed functions) under scan and result row budgets.",
      inputSchema: {
        type: "object",
        properties: {
          plan: { type: "object", description: "Canonical chdf IR Plan JSON object (`{ irVersion, root }`)." },
          limit: { type: "integer", minimum: 1, maximum: ctx.maxRows, description: `Maximum rows to return (capped at ${ctx.maxRows}).` },
        },
        required: ["plan"],
        additionalProperties: false,
      },
    });
  }

  if (ctx.hasManifest) {
    defs.push({
      name: "run_sealed_query",
      description:
        ctx.sealedAliases.length > 0
          ? `Execute a pre-approved sealed query with typed parameter validation. Available queries: ${ctx.sealedAliases.join(", ")}.`
          : "Execute a pre-approved sealed query from the manifest with typed parameter validation.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            ...(ctx.sealedAliases.length > 0 ? { enum: [...ctx.sealedAliases] } : {}),
            description: "Sealed query alias (or 64-character SHA-256 hash).",
          },
          params: {
            type: "object",
            description: "Typed query parameters matching the manifest entry schema.",
            additionalProperties: true,
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    });
  }

  return defs;
}

// ---- Core MCP Server ---------------------------------------------------------------------------

/** Create a pure, runtime-neutral MCP JSON-RPC 2.0 server dispatcher (`@chdf/chdf/mcp`, decision 0237). */
export function createMcpServer(options: McpServerOptions = {}): McpServer {
  if (!isPlain(options as unknown)) fail("E-TYPE", "createMcpServer() expects a plain options object.");
  const serverName = options.name ?? DEFAULT_SERVER_NAME;
  const serverVersion = options.version ?? DEFAULT_SERVER_VERSION;
  const defaultProtocol = options.protocolVersion ?? DEFAULT_PROTOCOL;
  const maxRows = options.maxResultRows !== undefined
    ? parsePositiveIntOption(options.maxResultRows, "maxResultRows")
    : options.maxRows !== undefined
      ? parsePositiveIntOption(options.maxRows, "maxRows")
      : DEFAULT_MAX_ROWS;
  const maxScanRows = parseNonNegLimitBigInt(options.maxScanRows, "maxScanRows");
  const maxScanBytes = parseNonNegLimitBigInt(options.maxScanBytes, "maxScanBytes");
  const allowSafePlans = options.allowSafePlans === true;
  const allowFunctions = options.allowFunctions ?? [];
  const requireCausal = options.requireCausal === true;
  const effectivePolicy = buildEffectivePolicy(options.policy, maxRows);

  const redactSet = new Set<string>(
    (options.redactColumns ?? []).map((c) => {
      if (typeof c !== "string" || !c.trim()) fail("E-TYPE", "redactColumns entries must be non-empty strings.");
      return c.trim();
    }),
  );

  const isRedacted = (colName: string, database?: string, table?: string): boolean => {
    if (redactSet.size === 0) return false;
    if (redactSet.has(colName)) return true;
    if (table && redactSet.has(`${table}.${colName}`)) return true;
    if (database && table && redactSet.has(`${database}.${table}.${colName}`)) return true;
    return false;
  };

  const redactRows = (
    rows: Record<string, unknown>[],
    database?: string,
    table?: string,
  ): { readonly rows: Record<string, unknown>[]; readonly redactedColumns: string[] } => {
    if (redactSet.size === 0 || rows.length === 0) return { rows, redactedColumns: [] };
    const hit = new Set<string>();
    const out = rows.map((row) => {
      let changed = false;
      const copy: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) {
        if (isRedacted(k, database, table)) {
          copy[k] = "[REDACTED]";
          hit.add(k);
          changed = true;
        } else {
          copy[k] = v;
        }
      }
      return changed ? copy : row;
    });
    return { rows: out, redactedColumns: [...hit].sort() };
  };

  // Resolve models map.
  const modelsMap = new Map<string, SemanticModel<any, any>>();
  if (options.model) modelsMap.set("default", options.model);
  if (options.models) {
    if (!isPlain(options.models)) fail("E-TYPE", "models must be a plain record of SemanticModel instances.");
    for (const [name, m] of Object.entries(options.models)) {
      if (FORBIDDEN_KEYS.has(name)) fail("E-IR", `Forbidden model name ${JSON.stringify(name)}.`);
      modelsMap.set(name, m);
    }
  }
  const modelNames = [...modelsMap.keys()];
  const defaultModel = modelsMap.get("default") ?? (modelNames.length === 1 ? modelsMap.get(modelNames[0]!) : undefined);
  const defaultModelSchema = defaultModel
    ? semanticModelToJsonSchema(defaultModel.describe(), {
        policy: effectivePolicy,
        ...(options.table !== undefined ? { table: options.table } : {}),
      }).parameters
    : undefined;

  // Resolve offline catalog when provided.
  const offlineCatalog: Catalog<any, any> | undefined = options.catalog
    ? isCatalogLike(options.catalog)
      ? options.catalog
      : isSnapshotLike(options.catalog)
        ? (buildCatalog(options.catalog) as Catalog<any, any>)
        : fail("E-TYPE", "catalog must be a Catalog or CatalogSnapshot.")
    : undefined;

  // Verify manifest eagerly (fail closed on tampered manifests / bad signatures).
  const verifiedManifest: SealManifest | undefined =
    options.manifest !== undefined
      ? Array.isArray(options.manifest)
        ? fail("E-TYPE", "manifest must be a SealManifest object (pass a manifest.json rather than raw EndpointSpec[]).")
        : verifyManifest(options.manifest, options.verifyManifest)
      : undefined;

  const sealedEntriesByAlias = new Map<string, SealedEntry>();
  const sealedEntriesByHash = new Map<string, SealedEntry>();
  if (verifiedManifest) {
    for (const entry of verifiedManifest.queries) {
      sealedEntriesByAlias.set(entry.alias, entry);
      sealedEntriesByHash.set(entry.hash, entry);
    }
  } else if (options.sealedClient) {
    const qMap = options.sealedClient.queries as unknown as Readonly<Record<string, SealedEntry>>;
    for (const entry of Object.values(qMap)) {
      if (entry && typeof entry === "object" && typeof entry.alias === "string" && typeof entry.hash === "string") {
        sealedEntriesByAlias.set(entry.alias, entry);
        sealedEntriesByHash.set(entry.hash, entry);
      }
    }
  }
  const sealedAliases = [...sealedEntriesByAlias.keys()].sort();
  const hasManifest = verifiedManifest !== undefined || options.sealedClient !== undefined;

  let lazySealedClient: SealedClient<any> | undefined = options.sealedClient;
  const getSealedClient = (): SealedClient<any> | undefined => {
    if (lazySealedClient) return lazySealedClient;
    if (!verifiedManifest) return undefined;
    if (verifiedManifest.target === "direct" && options.conn) {
      const tr = connectionTransport(options.conn);
      if (tr) {
        lazySealedClient = createSealedClient(verifiedManifest, { transport: tr });
        return lazySealedClient;
      }
    }
    if (options.sealedUrl) {
      lazySealedClient = createSealedClient(verifiedManifest, {
        url: options.sealedUrl,
        ...(options.sealedFetch ? { fetch: options.sealedFetch } : {}),
      });
      return lazySealedClient;
    }
    return undefined;
  };

  const toolDefs = buildToolDefinitions({
    hasModels: modelsMap.size > 0,
    modelNames,
    allowSafePlans,
    hasManifest,
    sealedAliases,
    maxRows,
    ...(defaultModelSchema ? { defaultModelSchema } : {}),
  });

  const activeCatalogOrConn = (): { readonly db: Record<string, Record<string, unknown>>; readonly info: () => CatalogInfo } | undefined => {
    if (options.conn) return options.conn as unknown as { readonly db: Record<string, Record<string, unknown>>; readonly info: () => CatalogInfo };
    if (offlineCatalog) return offlineCatalog as unknown as { readonly db: Record<string, Record<string, unknown>>; readonly info: () => CatalogInfo };
    return undefined;
  };

  const resolveModel = (nameArg: unknown): { readonly name: string; readonly model: SemanticModel<any, any> } => {
    if (modelsMap.size === 0) {
      fail("E-CAPABILITY", "No semantic model is configured on this MCP server.");
    }
    if (nameArg === undefined || nameArg === null || nameArg === "") {
      if (defaultModel) return { name: modelsMap.has("default") ? "default" : modelNames[0]!, model: defaultModel };
      fail("E-TYPE", `Multiple semantic models are registered (${modelNames.join(", ")}); specify "model".`);
    }
    if (typeof nameArg !== "string") fail("E-TYPE", "model must be a string.");
    const found = modelsMap.get(nameArg);
    if (!found) {
      fail("E-NAME", `Unknown semantic model ${JSON.stringify(nameArg)}.`, {
        suggestion: `Available models: ${modelNames.join(", ")}.`,
      });
    }
    return { name: nameArg, model: found };
  };

  const runFrameWithGuardrails = async (
    frame: Frame<any>,
    opts: { readonly applyLimit?: number; readonly database?: string; readonly table?: string },
  ): Promise<{
    readonly rows: Record<string, unknown>[];
    readonly columns: readonly { readonly name: string; readonly type: string }[];
    readonly compiled: CompiledQuery;
    readonly advisories: readonly unknown[];
    readonly causal: unknown;
    readonly estimate: Estimate | null;
    readonly rowCount: number;
    readonly truncated: boolean;
    readonly redactedColumns: readonly string[];
  }> => {
    const targetFrame = opts.applyLimit !== undefined ? frame.limit(opts.applyLimit) : frame;
    const causalCert = typeof targetFrame.checkCausal === "function" ? targetFrame.checkCausal() : null;
    if (requireCausal && causalCert && !causalCert.ok) {
      throw new ChdfError(
        "E-LAW",
        `Query failed causal check (requireCausal: true): ${causalCert.violations.map((v) => v.reason).join("; ") || "non-causal operation detected"}.`,
        { suggestion: "Remove forward-looking shifts/joins/windows or disable requireCausal." },
      );
    }
    if (!options.conn) {
      fail("E-OFFLINE", "No ClickHouse connection (`conn`) is configured on this MCP server.");
    }
    const attached = options.conn.attach(targetFrame);
    const compiled = attached.sql(options.now ? { now: options.now() } : {});
    const advisories = typeof attached.advise === "function" ? attached.advise() : [];

    let est: Estimate | null = null;
    let checkedEstimate = false;
    if (maxScanRows !== undefined || maxScanBytes !== undefined) {
      est = await attached.estimate();
      checkScanCircuitBreaker(est as Estimate & { bytes?: bigint | number }, maxScanRows, maxScanBytes);
      checkedEstimate = true;
    }

    const budget = buildBudget(maxScanRows, maxScanBytes, maxRows);
    const tbl = await attached.collect({
      budget,
      ...(checkedEstimate ? { skipEstimate: true } : {}),
    });
    const { rows: rawRows, columns } = serializeTableRows(tbl);
    const truncated = opts.applyLimit !== undefined ? rawRows.length >= opts.applyLimit : rawRows.length > maxRows;
    const boundedRows = rawRows.length > maxRows ? rawRows.slice(0, maxRows) : rawRows;
    const { rows, redactedColumns } = redactRows(boundedRows, opts.database, opts.table);
    return {
      rows,
      columns,
      compiled,
      advisories,
      causal: causalCert ? toJsonSafe(causalCert) : null,
      estimate: est,
      rowCount: rows.length,
      truncated,
      redactedColumns,
    };
  };

  // ---- Individual Tool Implementations ---------------------------------------------------------

  const handleListTables = (args: Record<string, unknown>): Record<string, unknown> => {
    const dbFilter = args["database"] !== undefined
      ? (typeof args["database"] === "string" ? args["database"] : fail("E-TYPE", "database must be a string."))
      : undefined;
    const tables: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    const active = activeCatalogOrConn();
    if (active) {
      const info = active.info();
      for (const tbl of info.tables) {
        if (dbFilter && tbl.database !== dbFilter) continue;
        if (!tableAllowed(effectivePolicy.allowTables, tbl.database, tbl.table)) continue;
        const key = `${tbl.database}.${tbl.table}`;
        seen.add(key);
        let roles: readonly string[] | undefined;
        const handle = active.db?.[tbl.database]?.[tbl.table] as { info?: () => FrameInfo } | undefined;
        if (handle && typeof handle.info === "function") {
          try {
            const fInfo = handle.info();
            const rSet = new Set<string>();
            for (const f of fInfo.fields) for (const r of f.roles) rSet.add(r);
            if (rSet.size > 0) roles = [...rSet].sort();
          } catch {
            // Unopened remote handle; skip field-level role extraction.
          }
        }
        tables.push({
          database: tbl.database,
          table: tbl.table,
          fullName: key,
          columns: tbl.columns ?? null,
          engine: tbl.engine ?? null,
          rows: tbl.rows !== undefined ? toJsonSafe(tbl.rows) : null,
          sortingKey: tbl.sortingKey ?? [],
          isView: tbl.isView === true,
          ...(tbl.viewKind ? { viewKind: tbl.viewKind } : {}),
          ...(roles ? { roles } : {}),
          comment: tbl.comment ?? "",
        });
      }
    }
    const modelSummaries: Record<string, unknown>[] = [];
    for (const [mName, model] of modelsMap.entries()) {
      const desc = model.describe();
      const mTables: string[] = [];
      for (const tDesc of desc.tables) {
        if (dbFilter && tDesc.database !== dbFilter) continue;
        if (!tableAllowed(effectivePolicy.allowTables, tDesc.database, tDesc.table)) continue;
        const key = `${tDesc.database}.${tDesc.table}`;
        mTables.push(key);
        if (!seen.has(key)) {
          seen.add(key);
          tables.push({
            database: tDesc.database,
            table: tDesc.table,
            fullName: key,
            columns: tDesc.columns.length,
            engine: null,
            rows: null,
            sortingKey: [],
            isView: tDesc.isView === true,
            ...(tDesc.viewKind ? { viewKind: tDesc.viewKind } : {}),
            measures: tDesc.measures.map((m) => m.name),
            dimensions: tDesc.dimensions.map((d) => d.name),
            comment: "",
          });
        }
      }
      modelSummaries.push({ name: mName, tables: mTables });
    }
    return {
      tables,
      models: modelSummaries,
      count: tables.length,
    };
  };

  const handleDescribeTable = (args: Record<string, unknown>): Record<string, unknown> => {
    const rawTable = args["table"];
    if (typeof rawTable !== "string" || !rawTable.trim()) fail("E-TYPE", "describe_table requires a non-empty string `table`.");
    const modelNameArg = args["model"];

    const active = activeCatalogOrConn();
    let database: string | undefined;
    let tableName: string | undefined;
    let frameInfo: FrameInfo | undefined;

    if (active) {
      const resolved = resolveCatalogDbTable(active.db, rawTable);
      database = resolved.database;
      tableName = resolved.table;
      if (!tableAllowed(effectivePolicy.allowTables, database, tableName)) {
        fail("E-ROLE", `Table "${database}.${tableName}" is not permitted by policy.allowTables.`);
      }
      const handle = resolved.handle as { info?: () => FrameInfo };
      if (handle && typeof handle.info === "function") {
        frameInfo = handle.info();
      }
    }

    // Look up matching semantic model metadata.
    let semanticTable: ModelDescription["tables"][number] | undefined;
    let matchedModelName: string | undefined;
    const candidateModels =
      typeof modelNameArg === "string" && modelNameArg
        ? [[modelNameArg, resolveModel(modelNameArg).model] as const]
        : [...modelsMap.entries()];
    for (const [mName, model] of candidateModels) {
      const desc = model.describe();
      for (const td of desc.tables) {
        const full = `${td.database}.${td.table}`;
        if (
          (database && tableName && td.database === database && td.table === tableName) ||
          rawTable.trim() === full ||
          rawTable.trim() === td.table
        ) {
          semanticTable = td;
          matchedModelName = mName;
          database ??= td.database;
          tableName ??= td.table;
          break;
        }
      }
      if (semanticTable) break;
    }

    if (!database || !tableName) {
      fail("E-NAME", `Table ${JSON.stringify(rawTable)} was not found in the catalog or semantic models.`);
    }
    if (!tableAllowed(effectivePolicy.allowTables, database, tableName)) {
      fail("E-ROLE", `Table "${database}.${tableName}" is not permitted by policy.allowTables.`);
    }

    const columns = frameInfo
      ? frameInfo.fields.map((f) => ({
          name: f.name,
          typeText: f.typeText ?? null,
          nullable: f.nullable ?? null,
          roles: f.roles,
          keys: f.keys ?? null,
          domain: isRedacted(f.name, database, tableName) ? { kind: "redacted" } : toJsonSafe(f.domain),
          comment: f.comment ?? "",
          ...(isRedacted(f.name, database, tableName) ? { redacted: true } : {}),
        }))
      : (semanticTable?.columnMeta ?? semanticTable?.columns.map((c) => ({ name: c })) ?? []).map((cm) => {
          const rec = cm as { name: string; typeText?: string; nullable?: boolean; roles?: readonly string[]; comment?: string };
          return {
            name: rec.name,
            typeText: rec.typeText ?? null,
            nullable: rec.nullable ?? null,
            roles: rec.roles ?? [],
            keys: null,
            domain: null,
            comment: rec.comment ?? "",
            ...(isRedacted(rec.name, database, tableName) ? { redacted: true } : {}),
          };
        });

    const primaryKey = frameInfo ? frameInfo.fields.filter((f) => f.keys?.primary).map((f) => f.name) : [];
    const sortingKey = frameInfo ? frameInfo.fields.filter((f) => f.keys?.sorting).map((f) => f.name) : [];
    const partitionKey = frameInfo ? frameInfo.fields.filter((f) => f.keys?.partition).map((f) => f.name) : [];

    return {
      database,
      table: tableName,
      fullName: `${database}.${tableName}`,
      columns,
      primaryKey,
      sortingKey,
      partitionKey,
      ...(frameInfo?.sources ? { sources: toJsonSafe(frameInfo.sources) } : {}),
      ...(semanticTable
        ? {
            model: matchedModelName,
            measures: toJsonSafe(semanticTable.measures),
            dimensions: toJsonSafe(semanticTable.dimensions),
            relations: toJsonSafe(semanticTable.relations),
            ...(semanticTable.roles ? { roles: toJsonSafe(semanticTable.roles) } : {}),
          }
        : {}),
    };
  };

  const handleSampleColumnValues = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const rawTable = args["table"];
    const column = args["column"];
    if (typeof rawTable !== "string" || !rawTable.trim()) fail("E-TYPE", "sample_column_values requires a non-empty `table`.");
    if (typeof column !== "string" || !column.trim()) fail("E-TYPE", "sample_column_values requires a non-empty `column`.");
    const reqLimit = args["limit"] !== undefined ? parsePositiveIntOption(args["limit"], "limit") : DEFAULT_SAMPLE_LIMIT;
    const effectiveLimit = Math.min(reqLimit, maxRows);
    const search = args["search"] !== undefined
      ? (typeof args["search"] === "string" ? args["search"] : fail("E-TYPE", "search must be a string."))
      : undefined;

    if (!options.conn) fail("E-OFFLINE", "sample_column_values requires a live `conn` on the MCP server.");
    const { database, table, handle } = resolveCatalogDbTable(
      options.conn.db as unknown as Record<string, Record<string, unknown>>,
      rawTable,
    );
    if (!tableAllowed(effectivePolicy.allowTables, database, table)) {
      fail("E-ROLE", `Table "${database}.${table}" is not permitted by policy.allowTables.`);
    }
    if (isRedacted(column, database, table)) {
      fail("E-ROLE", `Column "${database}.${table}.${column}" is redacted by server policy.`);
    }
    const frame = handle as Frame<any>;
    const fInfo = frame.info();
    const field = fInfo.fields.find((f) => f.name === column);
    if (!field) {
      fail("E-NAME", `Column ${JSON.stringify(column)} does not exist on "${database}.${table}".`, {
        suggestion: `Available columns: ${fInfo.fields.map((f) => f.name).join(", ")}.`,
      });
    }

    let query: Frame<any> = frame;
    if (search !== undefined && search.length > 0) {
      const parsed = field.typeText ? parseDtype(field.typeText) : undefined;
      const unwrap = (d: typeof parsed) => {
        let cur = d;
        while (cur && (cur.kind === "nullable" || cur.kind === "lowCardinality")) cur = cur.inner;
        return cur;
      };
      const core = unwrap(parsed);
      if (core && core.kind !== "string" && core.kind !== "enum") {
        fail("E-TYPE", `search filter is only supported on String/Enum columns, not ${field.typeText}.`);
      }
      query = (query as unknown as { filter(fn: (r: Record<string, any>) => unknown): Frame<any> }).filter(
        (r) => r[column].str.icontains(search),
      );
    }

    const countAlias = column === "count" ? "row_count" : "count";
    const aggFrame = (query as unknown as {
      groupBy(k: string): { agg(fn: () => Record<string, unknown>): Frame<any> };
    })
      .groupBy(column)
      .agg(() => ({ [countAlias]: count() }))
      .sortBy(descSpec(countAlias) as never)
      .limit(effectiveLimit);

    const attached = options.conn.attach(aggFrame);
    let est: Estimate | null = null;
    let checkedEstimate = false;
    if (maxScanRows !== undefined || maxScanBytes !== undefined) {
      est = await attached.estimate();
      checkScanCircuitBreaker(est as Estimate & { bytes?: bigint | number }, maxScanRows, maxScanBytes);
      checkedEstimate = true;
    }
    const budget = buildBudget(maxScanRows, maxScanBytes, effectiveLimit);
    const tbl = await attached.collect({
      budget,
      ...(checkedEstimate ? { skipEstimate: true } : {}),
    });
    const { rows } = serializeTableRows(tbl);
    return {
      table: `${database}.${table}`,
      column,
      values: rows.map((r) => ({ value: r[column] ?? null, count: r[countAlias] ?? 0 })),
      count: rows.length,
      truncated: rows.length >= effectiveLimit,
      ...(est ? { estimate: toJsonSafe(est) } : {}),
    };
  };

  const handleProfileTable = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const rawTable = args["table"];
    if (typeof rawTable !== "string" || !rawTable.trim()) fail("E-TYPE", "profile_table requires a non-empty `table`.");
    const maxColumns = args["maxColumns"] !== undefined
      ? Math.min(parsePositiveIntOption(args["maxColumns"], "maxColumns"), HARD_MAX_COLUMNS)
      : DEFAULT_MAX_COLUMNS;
    if (!options.conn) fail("E-OFFLINE", "profile_table requires a live `conn` on the MCP server.");

    const { database, table, handle } = resolveCatalogDbTable(
      options.conn.db as unknown as Record<string, Record<string, unknown>>,
      rawTable,
    );
    if (!tableAllowed(effectivePolicy.allowTables, database, table)) {
      fail("E-ROLE", `Table "${database}.${table}" is not permitted by policy.allowTables.`);
    }
    const frame = handle as Frame<any>;
    const fInfo = frame.info();
    const fieldByName = new Map(fInfo.fields.map((f) => [f.name, f]));

    let requestedCols: string[];
    if (args["columns"] !== undefined) {
      if (!Array.isArray(args["columns"]) || args["columns"].length === 0) {
        fail("E-TYPE", "columns must be a non-empty array of column names.");
      }
      requestedCols = args["columns"].map((c) => {
        if (typeof c !== "string" || !fieldByName.has(c)) {
          fail("E-NAME", `Column ${JSON.stringify(c)} does not exist on "${database}.${table}".`);
        }
        return c;
      });
    } else {
      requestedCols = fInfo.fields.slice(0, maxColumns).map((f) => f.name);
    }

    const selectedCols = requestedCols.slice(0, maxColumns);
    const allowedCols = selectedCols.filter((c) => !isRedacted(c, database, table));
    const redactedCols = selectedCols.filter((c) => isRedacted(c, database, table));

    let profile: Profile | null = null;
    let est: Estimate | null = null;
    if (allowedCols.length > 0) {
      const attached = options.conn.attach(frame);
      let checkedEstimate = false;
      if (maxScanRows !== undefined || maxScanBytes !== undefined) {
        est = await attached.estimate();
        checkScanCircuitBreaker(est as Estimate & { bytes?: bigint | number }, maxScanRows, maxScanBytes);
        checkedEstimate = true;
      }
      const budget = buildBudget(maxScanRows, maxScanBytes, maxRows);
      profile = await attached.describe({
        columns: allowedCols,
        top: 5,
        budget,
        ...(checkedEstimate ? { skipEstimate: true } : {}),
      });
    }

    const summaryByCol = new Map((profile?.columns ?? []).map((c) => [c.column, c]));
    const columnsOut = selectedCols.map((colName) => {
      if (isRedacted(colName, database, table)) {
        return {
          column: colName,
          typeText: fieldByName.get(colName)?.typeText ?? null,
          redacted: true,
        };
      }
      const s = summaryByCol.get(colName);
      if (!s) return { column: colName, typeText: fieldByName.get(colName)?.typeText ?? null };
      return {
        column: s.column,
        typeText: s.typeText,
        nulls: toJsonSafe(s.nulls),
        ...(s.nans !== undefined ? { nans: toJsonSafe(s.nans) } : {}),
        distinct: { count: toJsonSafe(s.distinct.count), exact: s.distinct.exact },
        ...(s.min !== undefined ? { min: s.min } : {}),
        ...(s.max !== undefined ? { max: s.max } : {}),
        ...(s.mean !== undefined ? { mean: s.mean } : {}),
        top: toJsonSafe(s.top),
      };
    });

    return {
      table: `${database}.${table}`,
      rows: profile ? toJsonSafe(profile.rows) : 0,
      complete: profile ? profile.complete : true,
      approximate: profile ? profile.approximate : [],
      columns: columnsOut,
      ...(redactedCols.length > 0 ? { redactedColumns: redactedCols } : {}),
      ...(est ? { estimate: toJsonSafe(est) } : {}),
    };
  };

  const handleSearchChdfGuide = (args: Record<string, unknown>): Record<string, unknown> => {
    const limit = args["limit"] !== undefined
      ? Math.min(parsePositiveIntOption(args["limit"], "limit"), HARD_MAX_GUIDE_LIMIT)
      : DEFAULT_GUIDE_LIMIT;
    if (args["name"] !== undefined) {
      if (typeof args["name"] !== "string") fail("E-TYPE", "name must be a string.");
      const results = lookupDoc(args["name"], options.extraDocs).slice(0, limit);
      return {
        query: args["name"],
        count: results.length,
        results: results.map((d) => ({
          name: d.name,
          category: d.category,
          summary: d.summary,
          signature: d.signature,
          ...(d.example ? { example: d.example } : {}),
        })),
      };
    }
    const q = args["query"] !== undefined
      ? (typeof args["query"] === "string" ? args["query"] : fail("E-TYPE", "query must be a string."))
      : "";
    const results = searchDocs(q, options.extraDocs).slice(0, limit);
    return {
      query: q,
      count: results.length,
      results: results.map((d) => ({
        name: d.name,
        category: d.category,
        summary: d.summary,
        signature: d.signature,
        ...(d.example ? { example: d.example } : {}),
      })),
    };
  };

  const handleQuerySemanticModel = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const { name: modelName, model } = resolveModel(args["model"]);
    const rawRequest = args["request"];
    if (!isPlain(rawRequest)) fail("E-TYPE", "query_semantic_model requires a plain object `request`.");
    assertNoForbiddenKeys(rawRequest, "request");

    const validation = safeValidateRequest(model, rawRequest, effectivePolicy);
    if (!validation.ok) {
      throw Object.assign(new ChdfError("E-IR", `AnalyticalRequest validation failed (${validation.errors.length} issue(s)).`), {
        _mcpPayload: {
          code: "E-IR",
          message: "AnalyticalRequest validation failed.",
          issues: validation.errors,
        },
      });
    }

    const reqWithLimit =
      validation.value.limit === undefined
        ? { ...validation.value, limit: effectivePolicy.maxLimit ?? maxRows }
        : validation.value;
    const frame = fromRequest(model, reqWithLimit, effectivePolicy);
    const dot = reqWithLimit.from.indexOf(".");
    const dbPart = dot >= 0 ? reqWithLimit.from.slice(0, dot) : undefined;
    const tblPart = dot >= 0 ? reqWithLimit.from.slice(dot + 1) : reqWithLimit.from;

    const res = await runFrameWithGuardrails(frame, { database: dbPart, table: tblPart });
    return {
      model: modelName,
      rows: res.rows,
      columns: res.columns,
      sql: res.compiled.sql,
      params: toJsonSafe(res.compiled.params),
      planHash: res.compiled.planHash,
      advisories: toJsonSafe(res.advisories),
      causal: res.causal,
      estimate: res.estimate ? toJsonSafe(res.estimate) : null,
      rowCount: res.rowCount,
      truncated: res.truncated,
      ...(res.redactedColumns.length > 0 ? { redactedColumns: res.redactedColumns } : {}),
    };
  };

  const handleQuerySafePlan = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (!allowSafePlans) {
      fail("E-CAPABILITY", "query_safe_plan is disabled by default; set allowSafePlans: true to enable safe IR execution (L11).");
    }
    if (!("plan" in args) || args["plan"] === undefined) {
      fail("E-TYPE", "query_safe_plan requires a `plan` JSON IR object.");
    }
    const requestedLimit = args["limit"] !== undefined ? parsePositiveIntOption(args["limit"], "limit") : maxRows;
    const effectiveLimit = Math.min(requestedLimit, maxRows);

    const plan = loadPlan(args["plan"], {
      mode: "safe",
      allowFunctions,
      ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
      ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
    });
    assertPlanTablesAllowed(plan, effectivePolicy.allowTables);

    if (!options.conn) fail("E-OFFLINE", "query_safe_plan requires a live `conn` on the MCP server.");
    const boundFrame = options.conn.frame(plan as never);
    const alreadyBounded = plan.root.kind === "limit" && plan.root.n <= effectiveLimit;
    const res = await runFrameWithGuardrails(boundFrame, {
      ...(alreadyBounded ? {} : { applyLimit: effectiveLimit }),
    });
    return {
      rows: res.rows,
      columns: res.columns,
      sql: res.compiled.sql,
      params: toJsonSafe(res.compiled.params),
      planHash: res.compiled.planHash,
      advisories: toJsonSafe(res.advisories),
      causal: res.causal,
      estimate: res.estimate ? toJsonSafe(res.estimate) : null,
      rowCount: res.rowCount,
      truncated: res.truncated,
      ...(res.redactedColumns.length > 0 ? { redactedColumns: res.redactedColumns } : {}),
    };
  };

  const handleRunSealedQuery = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (!hasManifest) {
      fail("E-CAPABILITY", "No sealed manifest or sealedClient is configured on this MCP server.");
    }
    const queryKey = args["query"];
    if (typeof queryKey !== "string" || !queryKey.trim()) {
      fail("E-TYPE", "run_sealed_query requires a non-empty string `query` (alias or hash).");
    }
    const entry = sealedEntriesByAlias.get(queryKey) ?? sealedEntriesByHash.get(queryKey);
    if (!entry) {
      fail("E-NAME", `Unknown sealed query ${JSON.stringify(queryKey)}.`, {
        suggestion: `Available sealed queries: ${sealedAliases.join(", ")}.`,
      });
    }
    const rawParams = args["params"] === undefined ? {} : args["params"];
    if (!isPlain(rawParams)) fail("E-TYPE", "run_sealed_query `params` must be a plain object.");
    assertNoForbiddenKeys(rawParams, "params");
    const sealedCall = bindSealedParams(entry, rawParams as Readonly<Record<string, BindValue>>);

    let resultData: Table | readonly Record<string, unknown>[];
    let directColumns: readonly { readonly name: string; readonly type: string }[] | undefined;
    if (options.sealedExecutor) {
      resultData = await options.sealedExecutor(entry, rawParams as Readonly<Record<string, BindValue>>, sealedCall);
    } else if (verifiedManifest?.target === "direct" && "sql" in entry && options.conn) {
      const tr = connectionTransport(options.conn);
      if (!tr) {
        fail("E-OFFLINE", "No underlying transport is attached to `conn` for direct sealed manifest execution.");
      }
      const present = new Set<string>(sealedCall.params.map((p) => p.name));
      const omitted = entry.parameters
        .filter((p) => !p.required && !p.serverOnly && !present.has(p.name))
        .map((p) => ({ name: p.name, type: p.type, required: false, many: Boolean(p.many) }));
      const directSettings: readonly (readonly [string, string])[] = [
        ...entry.settings,
        ["max_result_rows", String(maxRows + 1)],
        ["result_overflow_mode", "break"],
      ];
      const compiledLike = {
        planHash: entry.planHash,
        irVersion: "0.5.0",
        compilerVersion: entry.compilerVersion,
        sql: entry.sql,
        wireSql: `${entry.sql} FORMAT RowBinaryWithNamesAndTypes`,
        codec: "row_binary" as const,
        params: sealedCall.params,
        unbound: omitted,
        settings: directSettings,
        opaque: [],
        map: [],
        relative: [],
        checks: [],
        ledger: { laws: [], entries: [] },
      } as unknown as CompiledQuery;
      const res = await tr.execute({
        queryId: randomQueryId("chdf-mcp"),
        query: compiledLike,
        small: true,
      });
      const chunks: Uint8Array[] = [];
      for await (const chunk of res.batches) chunks.push(chunk);
      const decoded = decodeRowBinaryRaw(concatBytes(chunks));
      directColumns = decoded.columns.map((c) => ({ name: c.info.name, type: c.info.typeText }));
      const outRows: Record<string, unknown>[] = [];
      for (let r = 0; r < decoded.rows; r++) {
        const row: Record<string, unknown> = {};
        for (const col of decoded.columns) {
          const isNull = col.validity && ((col.validity[r >> 3]! >> (r & 7)) & 1) === 0;
          row[col.info.name] = isNull ? null : toJsonSafe(col.readValue(r));
        }
        outRows.push(row);
      }
      resultData = outRows;
    } else {
      const client = getSealedClient();
      if (!client) {
        fail("E-OFFLINE", "run_sealed_query requires `sealedExecutor`, `sealedClient`, `sealedUrl`, or a `conn` with a `direct` manifest.");
      }
      resultData = await client.run(entry.alias, rawParams as Readonly<Record<string, BindValue>>, {
        budget: { maxResultRows: maxRows },
      });
    }

    const { rows: rawRows, columns } = serializeTableRows(resultData);
    const truncated = rawRows.length > maxRows;
    const bounded = truncated ? rawRows.slice(0, maxRows) : rawRows;
    const { rows, redactedColumns } = redactRows(bounded);
    const outCols = directColumns ?? (columns.length > 0 ? columns : entry.columns.map((c) => ({ name: c.name, type: c.type })));
    return {
      query: entry.alias,
      hash: entry.hash,
      rows,
      columns: outCols,
      rowCount: rows.length,
      truncated,
      ...(redactedColumns.length > 0 ? { redactedColumns } : {}),
    };
  };

  // ---- Resources -------------------------------------------------------------------------------

  const listResources = (): readonly McpResource[] => {
    const out: McpResource[] = [
      {
        uri: "chdf://guide/summary",
        name: "chdf DSL Guide",
        description: "Generated reference for chdf verbs, operators, built-ins, laws, and error codes.",
        mimeType: "text/plain",
      },
    ];
    if (activeCatalogOrConn()) {
      out.push({
        uri: "chdf://catalog/schema",
        name: "Catalog Schema",
        description: "Catalog tables, views, columns, sorting keys, and semantic roles.",
        mimeType: "application/json",
      });
    }
    for (const mName of modelNames) {
      out.push({
        uri: `chdf://models/${encodeURIComponent(mName)}`,
        name: `Semantic Model (${mName})`,
        description: `Model description and JSON Schema for semantic model "${mName}".`,
        mimeType: "application/json",
      });
    }
    if (hasManifest) {
      out.push({
        uri: "chdf://manifest/queries",
        name: "Sealed Manifest Queries",
        description: "Approved sealed query aliases, parameter specs, columns, and governance metadata (no SQL).",
        mimeType: "application/json",
      });
    }
    return Object.freeze(out);
  };

  const readResource = (uri: string): McpResourceContent => {
    if (typeof uri !== "string" || !uri) fail("E-TYPE", "resources/read requires a non-empty string uri.");
    if (uri === "chdf://guide/summary") {
      return { uri, mimeType: "text/plain", text: guide(options.extraDocs ? { extra: options.extraDocs } : undefined) };
    }
    if (uri === "chdf://catalog/schema") {
      if (!activeCatalogOrConn()) fail("E-NAME", `Resource ${JSON.stringify(uri)} is not available (no catalog or connection configured).`);
      const payload = handleListTables({});
      return { uri, mimeType: "application/json", text: JSON.stringify(toJsonSafe(payload), null, 2) };
    }
    if (uri.startsWith("chdf://models/")) {
      const mName = decodeURIComponent(uri.slice("chdf://models/".length));
      const model = modelsMap.get(mName);
      if (!model) fail("E-NAME", `Unknown semantic model resource ${JSON.stringify(uri)}.`);
      const desc = model.describe();
      const filteredTables = desc.tables.filter((t) => tableAllowed(effectivePolicy.allowTables, t.database, t.table));
      const schema = semanticModelToJsonSchema(desc, { policy: effectivePolicy });
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(toJsonSafe({ name: mName, tables: filteredTables, schema }), null, 2),
      };
    }
    if (uri === "chdf://manifest/queries") {
      if (!hasManifest) fail("E-NAME", `Resource ${JSON.stringify(uri)} is not available (no manifest configured).`);
      const entries = [...sealedEntriesByAlias.values()].map((e) => ({
        alias: e.alias,
        hash: e.hash,
        parameters: e.parameters.filter((p) => !p.serverOnly),
        columns: e.columns,
        ...(e.governance ? { governance: e.governance } : {}),
      }));
      return { uri, mimeType: "application/json", text: JSON.stringify(toJsonSafe({ queries: entries }), null, 2) };
    }
    fail("E-NAME", `Unknown MCP resource ${JSON.stringify(uri)}.`);
  };

  // ---- Tool Dispatch ---------------------------------------------------------------------------

  const callTool = async (name: string, rawArgs: unknown = {}): Promise<McpToolResult> => {
    try {
      if (typeof name !== "string" || !name) fail("E-TYPE", "tools/call requires a non-empty string `name`.");
      const args = rawArgs === undefined ? {} : rawArgs;
      if (!isPlain(args)) fail("E-TYPE", "tools/call `arguments` must be a plain object.");
      assertNoForbiddenKeys(args, "tool arguments");

      switch (name) {
        case "list_tables":
          return makeToolSuccess(handleListTables(args));
        case "describe_table":
          return makeToolSuccess(handleDescribeTable(args));
        case "sample_column_values":
          return makeToolSuccess(await handleSampleColumnValues(args));
        case "profile_table":
          return makeToolSuccess(await handleProfileTable(args));
        case "search_chdf_guide":
          return makeToolSuccess(handleSearchChdfGuide(args));
        case "query_semantic_model":
          return makeToolSuccess(await handleQuerySemanticModel(args));
        case "query_safe_plan":
          return makeToolSuccess(await handleQuerySafePlan(args));
        case "run_sealed_query":
          return makeToolSuccess(await handleRunSealedQuery(args));
        default:
          return makeToolError({
            code: "E-NAME",
            message: `Unknown MCP tool ${JSON.stringify(name)}.`,
            availableTools: toolDefs.map((d) => d.name),
          });
      }
    } catch (err) {
      if (err && typeof err === "object" && "_mcpPayload" in err) {
        return makeToolError((err as { _mcpPayload: Record<string, unknown> })._mcpPayload);
      }
      return makeToolError(formatErrorPayload(err));
    }
  };

  // ---- JSON-RPC 2.0 Message Dispatcher ---------------------------------------------------------

  const handleMessage = async (raw: unknown): Promise<JsonRpcResponse | null> => {
    let msg: unknown = raw;
    if (typeof raw === "string") {
      try {
        msg = JSON.parse(raw);
      } catch {
        return {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON." },
        };
      }
    }
    if (!isPlain(msg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: expected JSON-RPC 2.0 object." },
      };
    }

    const hasId = Object.hasOwn(msg, "id") && msg["id"] !== undefined;
    const rawId = msg["id"];
    const id: JsonRpcId =
      typeof rawId === "string" || typeof rawId === "number" || rawId === null ? rawId : null;

    if (msg["jsonrpc"] !== "2.0" || typeof msg["method"] !== "string" || !msg["method"]) {
      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request: requires jsonrpc \"2.0\" and non-empty string method." },
      };
    }

    const method = msg["method"];
    const params = msg["params"];

    // JSON-RPC notifications (no id, or MCP notifications/*) never produce a response.
    if (!hasId || method.startsWith("notifications/")) {
      return null;
    }

    try {
      assertNoForbiddenKeys(msg, "JSON-RPC message");
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: err instanceof Error ? err.message : String(err) },
      };
    }

    switch (method) {
      case "initialize": {
        const reqProto = isPlain(params) && typeof params["protocolVersion"] === "string"
          ? params["protocolVersion"]
          : undefined;
        const protocolVersion =
          reqProto && (SUPPORTED_PROTOCOLS as readonly string[]).includes(reqProto)
            ? reqProto
            : defaultProtocol;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: serverName, version: serverVersion },
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: toolDefs } };
      case "tools/call": {
        if (!isPlain(params) || typeof params["name"] !== "string" || !params["name"]) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: tools/call requires { name: string, arguments?: object }." },
          };
        }
        const res = await callTool(params["name"], params["arguments"]);
        return { jsonrpc: "2.0", id, result: res };
      }
      case "resources/list":
        return { jsonrpc: "2.0", id, result: { resources: listResources() } };
      case "resources/read": {
        if (!isPlain(params) || typeof params["uri"] !== "string" || !params["uri"]) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: resources/read requires { uri: string }." },
          };
        }
        try {
          const content = readResource(params["uri"]);
          return { jsonrpc: "2.0", id, result: { contents: [content] } };
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32002,
              message: err instanceof Error ? err.message : String(err),
              data: formatErrorPayload(err),
            },
          };
        }
      }
      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}.` },
        };
    }
  };

  return Object.freeze({
    handleMessage,
    listTools: () => Object.freeze([...toolDefs]),
    callTool,
    listResources,
    readResource,
  });
}

// ---- Stdio Transport (zero node:* imports) -----------------------------------------------------

/** Run an MCP server over newline-delimited JSON-RPC stdio (or custom Node/Web streams). */
export async function serveMcpStdio(options: McpStdioOptions = {}): Promise<void> {
  const server = createMcpServer(options);
  const g = globalThis as {
    process?: {
      stdin?: McpStdioInputLike;
      stdout?: McpStdioOutputLike;
    };
  };
  const input = options.input ?? g.process?.stdin;
  const output = options.output ?? g.process?.stdout;
  if (!input || !output) {
    fail("E-CAPABILITY", "serveMcpStdio() requires readable input and writable output streams (pass { input, output } outside Node.js).");
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const webWriter = typeof output.getWriter === "function" ? output.getWriter() : undefined;

  const writeJson = async (payload: JsonRpcResponse | readonly JsonRpcResponse[]): Promise<void> => {
    const line = `${JSON.stringify(payload)}\n`;
    if (webWriter) {
      await webWriter.write(encoder.encode(line));
      return;
    }
    if (typeof output.write === "function") {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        let settled = false;
        const done = (err?: unknown): void => {
          if (!settled) {
            settled = true;
            if (err) rejectWrite(err);
            else resolveWrite();
          }
        };
        try {
          const ok = (output.write as (chunk: string, cb?: (err?: unknown) => void) => unknown)(line, done);
          if (ok === true || (output.write as Function).length < 2) done();
        } catch (err) {
          done(err);
        }
      });
    }
  };

  let buffer = "";
  let chain = Promise.resolve();
  const signal = options.signal;
  let stopped = signal?.aborted === true;

  const processLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.trim();
    if (!line || stopped) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      await writeJson({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON." },
      });
      return;
    }
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        await writeJson({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request: empty batch." },
        });
        return;
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        const res = await server.handleMessage(item);
        if (res !== null) responses.push(res);
      }
      if (responses.length > 0) await writeJson(responses);
      return;
    }
    const res = await server.handleMessage(parsed);
    if (res !== null) await writeJson(res);
  };

  const enqueueChunk = (chunk: unknown): void => {
    if (stopped) return;
    const text =
      typeof chunk === "string"
        ? chunk
        : chunk instanceof Uint8Array
          ? decoder.decode(chunk, { stream: true })
          : String(chunk);
    buffer += text;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      chain = chain.then(() => processLine(line));
      nl = buffer.indexOf("\n");
    }
  };

  const flushTail = async (): Promise<void> => {
    const tail = buffer + decoder.decode();
    buffer = "";
    if (tail.trim()) {
      chain = chain.then(() => processLine(tail));
    }
    await chain;
  };

  if (stopped) return;

  try {
    if (typeof input.getReader === "function") {
      const reader = input.getReader();
      const onAbort = (): void => {
        stopped = true;
        void reader.cancel().catch(() => {});
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        for (;;) {
          if (stopped) break;
          const { done, value } = await reader.read();
          if (done) break;
          enqueueChunk(value);
        }
        await flushTail();
      } finally {
        signal?.removeEventListener("abort", onAbort);
        reader.releaseLock();
      }
    } else if (typeof input[Symbol.asyncIterator] === "function") {
      await new Promise<void>((resolveDone, rejectDone) => {
        const onAbort = (): void => {
          stopped = true;
          chain.then(() => resolveDone(), rejectDone);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        (async () => {
          try {
            for await (const chunk of input as AsyncIterable<unknown>) {
              if (stopped) break;
              enqueueChunk(chunk);
            }
            await flushTail();
            if (!stopped) resolveDone();
          } catch (err) {
            if (!stopped) rejectDone(err);
          } finally {
            signal?.removeEventListener("abort", onAbort);
          }
        })();
      });
    } else if (typeof input.on === "function") {
      await new Promise<void>((resolveDone, rejectDone) => {
        const detach = (): void => {
          const rm = input.off ?? input.removeListener;
          rm?.call(input, "data", onData);
          rm?.call(input, "end", onEnd);
          rm?.call(input, "error", onErr);
          signal?.removeEventListener("abort", onAbort);
        };
        const onData = (chunk: unknown): void => enqueueChunk(chunk);
        const onEnd = (): void => {
          detach();
          flushTail().then(() => resolveDone(), rejectDone);
        };
        const onErr = (err: unknown): void => {
          detach();
          rejectDone(err);
        };
        const onAbort = (): void => {
          stopped = true;
          detach();
          chain.then(() => resolveDone(), rejectDone);
        };
        input.on!("data", onData);
        input.on!("end", onEnd);
        input.on!("error", onErr);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    } else {
      fail("E-TYPE", "serveMcpStdio() input stream must implement getReader(), Symbol.asyncIterator, or EventEmitter on('data').");
    }
  } finally {
    if (webWriter) {
      webWriter.releaseLock();
    }
  }
}

// ---- WinterCG Web-Fetch Streamable HTTP Handler ------------------------------------------------

interface ResolvedCors {
  readonly origin: string | ReadonlySet<string> | ((origin: string, req: Request) => boolean | string | null | undefined);
  readonly credentials: boolean;
  readonly allowMethodsCsv: string;
  readonly allowHeadersCsv: string;
  readonly exposeHeadersCsv: string;
  readonly maxAgeStr: string;
}

function resolveCors(raw: boolean | CorsOptions | undefined): ResolvedCors | undefined {
  if (raw === undefined || raw === false) return undefined;
  const cfg: CorsOptions = raw === true ? {} : raw;
  if (!isPlain(cfg)) fail("E-TYPE", "cors must be a boolean or plain CorsOptions object.");
  if (cfg.credentials !== undefined && typeof cfg.credentials !== "boolean") {
    fail("E-TYPE", "cors.credentials must be a boolean.");
  }
  const credentials = cfg.credentials === true;
  let origin: ResolvedCors["origin"];
  if (cfg.origin === undefined) {
    if (credentials) fail("E-TYPE", 'cors.credentials: true requires an explicit non-wildcard cors.origin.');
    origin = "*";
  } else if (typeof cfg.origin === "string") {
    if (!cfg.origin || /[\r\n\0\s]/.test(cfg.origin)) {
      fail("E-TYPE", "cors.origin must be a non-empty origin without whitespace.");
    }
    if (cfg.origin === "*" && credentials) fail("E-TYPE", 'cors.origin cannot be "*" when cors.credentials is true.');
    origin = cfg.origin;
  } else if (Array.isArray(cfg.origin)) {
    const set = new Set<string>();
    for (const item of cfg.origin) {
      if (typeof item !== "string" || !item || /[\r\n\0\s]/.test(item)) {
        fail("E-TYPE", "Every cors.origin entry must be a non-empty origin string.");
      }
      if (item === "*" && credentials) fail("E-TYPE", 'cors.origin cannot include "*" when cors.credentials is true.');
      set.add(item);
    }
    origin = set;
  } else if (typeof cfg.origin === "function") {
    origin = cfg.origin as (origin: string, req: Request) => boolean | string | null | undefined;
  } else {
    fail("E-TYPE", "cors.origin must be a string, array of strings, or callback.");
  }

  const checkTokens = (arr: unknown, label: string, re: RegExp, fallback: readonly string[]): readonly string[] => {
    if (arr === undefined) return fallback;
    if (!Array.isArray(arr) || arr.length === 0) fail("E-TYPE", `${label} must be a non-empty array of strings.`);
    for (const tok of arr) {
      if (typeof tok !== "string" || !re.test(tok)) fail("E-TYPE", `Invalid token ${JSON.stringify(tok)} in ${label}.`);
    }
    return arr as readonly string[];
  };

  const allowMethods = checkTokens(cfg.allowMethods, "cors.allowMethods", HTTP_METHOD_TOKEN_RE, DEFAULT_CORS_ALLOW_METHODS);
  const allowHeaders = checkTokens(cfg.allowHeaders, "cors.allowHeaders", HEADER_TOKEN_RE, DEFAULT_CORS_ALLOW_HEADERS);
  const exposeHeaders = checkTokens(cfg.exposeHeaders, "cors.exposeHeaders", HEADER_TOKEN_RE, DEFAULT_CORS_EXPOSE_HEADERS);
  const maxAge = cfg.maxAge ?? 86_400;
  if (typeof maxAge !== "number" || !Number.isSafeInteger(maxAge) || maxAge < 0) {
    fail("E-TYPE", "cors.maxAge must be a non-negative integer.");
  }

  return {
    origin,
    credentials,
    allowMethodsCsv: allowMethods.join(", "),
    allowHeadersCsv: allowHeaders.join(", "),
    exposeHeadersCsv: exposeHeaders.join(", "),
    maxAgeStr: String(maxAge),
  };
}

async function readBoundedText(req: Request, maxBytes: number): Promise<string> {
  const clHdr = req.headers.get("content-length");
  if (clHdr !== null) {
    const cl = Number(clHdr.trim());
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new ChdfError("E-BUDGET", `Request body exceeds maximum size of ${maxBytes} bytes.`, { httpStatus: 413 });
    }
  }
  if (req.body && typeof req.body.getReader === "function") {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          void reader.cancel().catch(() => {});
          throw new ChdfError("E-BUDGET", `Request body exceeds maximum size of ${maxBytes} bytes.`, { httpStatus: 413 });
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(merged);
  }
  const text = await req.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new ChdfError("E-BUDGET", `Request body exceeds maximum size of ${maxBytes} bytes.`, { httpStatus: 413 });
  }
  return text;
}

/** Create a WinterCG Web-Fetch Streamable HTTP MCP handler (`(req: Request) => Promise<Response>`, decision 0237). */
export function createMcpHandler(options: McpHandlerOptions = {}): (request: Request) => Promise<Response> {
  const server = createMcpServer(options);
  const cors = resolveCors(options.cors);
  const maxBodyBytes = options.maxBodyBytes !== undefined
    ? parsePositiveIntOption(options.maxBodyBytes, "maxBodyBytes")
    : DEFAULT_MAX_BODY_BYTES;
  const authorize = options.authorize;
  if (authorize !== undefined && typeof authorize !== "function") {
    fail("E-TYPE", "createMcpHandler({ authorize }) must be a function.");
  }

  let matchPath: string | undefined;
  if (options.path !== undefined) {
    if (typeof options.path !== "string" || !options.path.startsWith("/") || /[?#%]|\.\./.test(options.path)) {
      fail("E-TYPE", `Invalid createMcpHandler({ path }) value ${JSON.stringify(options.path)}.`);
    }
    matchPath = options.path === "/" ? "/" : options.path.replace(/\/+$/, "");
  }

  const resolveAllowOrigin = (req: Request): string | undefined => {
    if (!cors) return undefined;
    const reqOrigin = req.headers.get("origin");
    if (cors.origin === "*") return "*";
    if (!reqOrigin) return undefined;
    if (typeof cors.origin === "string") return cors.origin === reqOrigin ? reqOrigin : undefined;
    if (typeof cors.origin !== "function") return cors.origin.has(reqOrigin) ? reqOrigin : undefined;
    try {
      const res = cors.origin(reqOrigin, req);
      if (res === true) return reqOrigin;
      if (typeof res === "string" && res.length > 0 && !/[\r\n\0\s]/.test(res)) {
        if (res === "*" && cors.credentials) return undefined;
        return res;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const applyCors = (req: Request, headers: Headers, isPreflight: boolean): void => {
    if (!cors) return;
    const allowOrigin = resolveAllowOrigin(req);
    if (allowOrigin !== undefined) {
      headers.set("access-control-allow-origin", allowOrigin);
      if (cors.credentials) headers.set("access-control-allow-credentials", "true");
    }
    headers.set("access-control-expose-headers", cors.exposeHeadersCsv);
    if (isPreflight) {
      headers.set("access-control-allow-methods", cors.allowMethodsCsv);
      headers.set("access-control-allow-headers", cors.allowHeadersCsv);
      headers.set("access-control-max-age", cors.maxAgeStr);
    }
    const existingVary = headers.get("vary");
    if (!existingVary) headers.set("vary", "Origin");
    else if (!existingVary.toLowerCase().split(",").map((s) => s.trim()).includes("origin")) {
      headers.set("vary", `${existingVary}, Origin`);
    }
  };

  const jsonRes = (req: Request, status: number, body: unknown, extra?: Record<string, string>): Response => {
    const h = new Headers({ "content-type": "application/json; charset=utf-8", ...(extra ?? {}) });
    applyCors(req, h, false);
    return new Response(JSON.stringify(body), { status, headers: h });
  };

  return async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase();
    if (matchPath !== undefined) {
      let pathname: string;
      try {
        pathname = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
      } catch {
        return jsonRes(request, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request URL." } });
      }
      if (pathname !== matchPath) {
        return jsonRes(request, 404, { jsonrpc: "2.0", id: null, error: { code: -32601, message: `Not found: ${pathname}.` } });
      }
    }

    if (method === "OPTIONS") {
      if (cors) {
        const h = new Headers();
        applyCors(request, h, true);
        return new Response(null, { status: 204, headers: h });
      }
      return jsonRes(request, 405, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Method OPTIONS not allowed." } }, { allow: "POST" });
    }

    if (method !== "POST") {
      const allow = cors ? "POST, OPTIONS" : "POST";
      return jsonRes(
        request,
        405,
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: `Method ${method} not allowed; use POST.` } },
        { allow },
      );
    }

    if (authorize) {
      try {
        const authOut = await authorize(request);
        if (authOut instanceof Response) {
          const h = new Headers(authOut.headers);
          applyCors(request, h, false);
          return new Response(authOut.body, { status: authOut.status, statusText: authOut.statusText, headers: h });
        }
      } catch (err) {
        const rawStatus =
          err !== null && typeof err === "object"
            ? ((err as { httpStatus?: unknown }).httpStatus ?? (err as { status?: unknown }).status)
            : undefined;
        const status = rawStatus === 401 || rawStatus === 403 ? rawStatus : 500;
        const message = status === 401 ? "Unauthorized." : status === 403 ? "Forbidden." : "Authorization failed.";
        return jsonRes(request, status, { jsonrpc: "2.0", id: null, error: { code: -32001, message } });
      }
    }

    let text: string;
    try {
      text = await readBoundedText(request, maxBodyBytes);
    } catch (err) {
      const status = err instanceof ChdfError && err.httpStatus ? err.httpStatus : 413;
      return jsonRes(request, status, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: err instanceof Error ? err.message : "Request body too large." },
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return jsonRes(request, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON." },
      });
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        return jsonRes(request, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request: empty JSON-RPC batch." },
        });
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        const res = await server.handleMessage(item);
        if (res !== null) responses.push(res);
      }
      if (responses.length === 0) {
        const h = new Headers();
        applyCors(request, h, false);
        return new Response(null, { status: 202, headers: h });
      }
      return jsonRes(request, 200, responses);
    }

    const res = await server.handleMessage(parsed);
    if (res === null) {
      const h = new Headers();
      applyCors(request, h, false);
      return new Response(null, { status: 202, headers: h });
    }
    return jsonRes(request, 200, res);
  };
}

// ---- LLM Function-Calling Adapters -------------------------------------------------------------

/**
 * Emit OpenAI, Anthropic, or Gemini tool definitions from a `SemanticModel`, `SealManifest`,
 * or `McpServerOptions` configuration (`@chdf/chdf/mcp`, decision 0237).
 */
export function toLlmTools(
  target: SemanticModel<any, any> | SealManifestInput | readonly EndpointSpecInput[] | McpServerOptions,
  options: LlmToolsOptions = {},
): readonly LlmToolDefinition[] {
  const provider: LlmProvider = options.provider ?? "openai";
  if (provider !== "openai" && provider !== "anthropic" && provider !== "gemini") {
    fail("E-TYPE", `Unsupported LLM provider ${JSON.stringify(provider)}; expected "openai", "anthropic", or "gemini".`);
  }

  let serverOpts: McpServerOptions;
  let defaultFilter: readonly string[] | undefined = options.tools;

  if (isSemanticModelLike(target)) {
    serverOpts = {
      model: target,
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      ...(options.table !== undefined ? { table: options.table } : {}),
    };
    defaultFilter ??= ["query_semantic_model"];
  } else if (isManifestLike(target)) {
    serverOpts = {
      manifest: target,
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
    };
    defaultFilter ??= ["run_sealed_query"];
  } else if (isPlain(target)) {
    serverOpts = {
      ...(target as McpServerOptions),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      ...(options.table !== undefined ? { table: options.table } : {}),
      ...(options.allowSafePlans !== undefined ? { allowSafePlans: options.allowSafePlans } : {}),
    };
  } else {
    fail("E-TYPE", "toLlmTools() expects a SemanticModel, SealManifest, or McpServerOptions object.");
  }

  const server = createMcpServer(serverOpts);
  let defs = server.listTools();
  if (defaultFilter) {
    const allow = new Set(defaultFilter);
    defs = defs.filter((d) => allow.has(d.name));
  }
  return Object.freeze(defs.map((d) => Object.freeze(formatToolForProvider(d, provider))));
}

/**
 * Execute an OpenAI, Anthropic, or Gemini tool call in-process through the identical
 * guardrailed `createMcpServer()` pipeline (`@chdf/chdf/mcp`, decision 0237).
 */
export async function executeLlmToolCall(
  options: McpServerOptions,
  call: LlmToolCall,
): Promise<LlmToolCallExecutionResult> {
  if (!isPlain(call as unknown)) fail("E-TYPE", "executeLlmToolCall() expects a plain tool call object.");
  const id = typeof call.id === "string" ? call.id : undefined;
  const name =
    typeof call.function?.name === "string"
      ? call.function.name
      : typeof call.name === "string"
        ? call.name
        : "";
  if (!name) {
    const result = makeToolError({ code: "E-TYPE", message: "Tool call is missing a tool `name`." });
    return { ok: false, name: "", ...(id ? { id } : {}), error: result.structuredContent as { code: string; message: string }, result };
  }

  const rawArgsCandidate =
    call.function?.arguments !== undefined
      ? call.function.arguments
      : call.arguments !== undefined
        ? call.arguments
        : call.input !== undefined
          ? call.input
          : call.args;

  let argsObj: Record<string, unknown> = {};
  if (typeof rawArgsCandidate === "string") {
    try {
      const parsed = JSON.parse(rawArgsCandidate) as unknown;
      if (!isPlain(parsed)) throw new Error("Tool arguments JSON must be an object.");
      argsObj = parsed;
    } catch (err) {
      const payload = { code: "E-IR", message: `Invalid tool call arguments JSON: ${err instanceof Error ? err.message : String(err)}` };
      const result = makeToolError(payload);
      return { ok: false, name, ...(id ? { id } : {}), error: payload, result };
    }
  } else if (rawArgsCandidate !== undefined) {
    if (!isPlain(rawArgsCandidate)) {
      const payload = { code: "E-TYPE", message: "Tool call arguments must be a plain object or JSON string." };
      const result = makeToolError(payload);
      return { ok: false, name, ...(id ? { id } : {}), error: payload, result };
    }
    argsObj = rawArgsCandidate;
  }

  // Ergonomic unwrap: if caller passes a direct AnalyticalRequest (`{ from: ... }`) to `query_semantic_model`, wrap it under `{ request }`.
  if (name === "query_semantic_model" && !Object.hasOwn(argsObj, "request") && Object.hasOwn(argsObj, "from")) {
    argsObj = { request: argsObj };
  }

  const server = createMcpServer(options);
  const result = await server.callTool(name, argsObj);
  if (result.isError) {
    const errObj = (result.structuredContent ?? { code: "E-INTERNAL", message: "Tool failed." }) as {
      code: string;
      message: string;
      [k: string]: unknown;
    };
    return { ok: false, name, ...(id ? { id } : {}), error: errObj, result };
  }
  return { ok: true, name, ...(id ? { id } : {}), data: result.structuredContent ?? {}, result };
}
