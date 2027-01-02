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
import { checkCausalPlan } from "./causal.ts";
import { connectionTransport } from "./connect.ts";
import { parseDtype } from "./dtype.ts";
import { ChdfError, fail } from "./errors.ts";
import { count, descSpec } from "./expr.ts";
import { guide, lookupDoc, searchDocs } from "./guide.ts";
import { concatBytes, randomQueryId } from "./http-wire.ts";
import { semanticModelToJsonSchema } from "./jsonschema.ts";
import { loadPlan } from "./load.ts";
import {
  buildMcpAppExplorerHtml,
  MCP_APP_CSP_META,
  MCP_APP_EXPLORER_URI,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  type McpAppCspMeta,
  type McpAppExplorerOptions,
  type McpAppMeasureMeta,
} from "./mcp-app-ui.ts";
import { fromRequest, safeValidateRequest } from "./model.ts";
import { planHash } from "./plan.ts";
import {
  createReceiptLedger,
  hashPayload,
  type AnalyticalReceipt,
  type Ed25519PublicJwk,
  type ReceiptAlgorithm,
  type ReceiptLedger,
} from "./receipt.ts";
import { NONE } from "./roles.ts";
import { decodeRowBinaryRaw } from "./rowbinary.ts";
import { bindSealedParams, createSealedClient, verifyManifest } from "./sealed.ts";
import { sha256Hex } from "./sha256.ts";
import { fixedDuration } from "./value.ts";

/** MCP resource URI exposing the hash-chained ALLOW/REFUSE analytical receipts ledger when `receipts` is enabled. */
export const MCP_RECEIPTS_RESOURCE_URI = "chdf://receipts/chain" as const;

export {
  buildMcpAppExplorerHtml,
  MCP_APP_CSP_META,
  MCP_APP_EXPLORER_URI,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  type McpAppCspMeta,
  type McpAppExplorerOptions,
  type McpAppMeasureMeta,
};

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

export interface McpToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolUiMeta {
  readonly resourceUri?: string;
  readonly visibility?: readonly ("model" | "app")[];
}

export interface McpResourceUiMeta {
  readonly csp?: McpAppCspMeta;
  readonly prefersBorder?: boolean;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: McpToolAnnotations;
  readonly _meta?: {
    readonly ui?: McpToolUiMeta;
    readonly [key: string]: unknown;
  };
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
  readonly _meta?: {
    readonly ui?: McpResourceUiMeta;
    readonly [key: string]: unknown;
  };
}

export interface McpResourceContent {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text: string;
  readonly _meta?: {
    readonly ui?: McpResourceUiMeta;
    readonly [key: string]: unknown;
  };
}

export interface McpPromptArgument {
  readonly name: string;
  readonly description?: string;
  readonly required?: boolean;
}

export interface McpPromptDefinition {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: readonly McpPromptArgument[];
}

export interface McpPromptMessage {
  readonly role: "user" | "assistant";
  readonly content: McpToolContent;
}

export interface McpPromptResult {
  readonly description?: string;
  readonly messages: readonly McpPromptMessage[];
}

export interface McpPromptEntry extends McpPromptDefinition {
  readonly render: (args: Readonly<Record<string, string>>) => McpPromptResult | Promise<McpPromptResult>;
}

export type McpRedactFn = (
  rows: readonly Record<string, unknown>[],
  context: {
    readonly database?: string;
    readonly table?: string;
    readonly tenantId?: string;
    readonly meta?: Readonly<Record<string, unknown>>;
  },
) => readonly Record<string, unknown>[];

export interface McpAuthContext {
  readonly policy?: RequestPolicy;
  readonly serverParams?: Readonly<Record<string, BindValue>>;
  readonly conn?: Connection<any, any>;
  readonly tenantId?: string;
  readonly redact?: readonly string[] | McpRedactFn;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface McpOAuthOptions {
  /** Protected resource identifier URL (RFC 9728 `resource`, defaults to request origin + handler path). */
  readonly resource?: string;
  /** OAuth 2.1 authorization server issuer URL(s) (`authorization_servers`). */
  readonly authorizationServers: readonly string[];
  /** Optional supported OAuth scopes (`scopes_supported`). */
  readonly scopesSupported?: readonly string[];
  /** Optional bearer token transport methods (defaults to `["header"]`). */
  readonly bearerMethodsSupported?: readonly ("header" | "body" | "query")[];
  /** Optional human-readable documentation URL (`resource_documentation`). */
  readonly resourceDocumentation?: string;
  /** Optional override for the full metadata URL advertised in `WWW-Authenticate`. */
  readonly resourceMetadataUrl?: string;
}

export interface VerifiedQueryEntry {
  readonly id: string;
  readonly question: string;
  readonly model?: string;
  readonly request?: Record<string, unknown>;
  readonly ir?: Record<string, unknown>;
  readonly planHash?: string;
  readonly causal?: boolean;
  readonly tags?: readonly string[];
  readonly description?: string;
}

export interface EvaluatedVerifiedQuery {
  readonly id: string;
  readonly question: string;
  readonly model?: string;
  readonly tags: readonly string[];
  readonly description?: string;
  readonly planHash: string | null;
  readonly pinnedPlanHash: string | null;
  readonly planHashMatch: boolean | null;
  readonly causal: {
    readonly ok: boolean;
    readonly violations: readonly unknown[];
    readonly opaque: readonly unknown[];
  } | null;
  readonly causalRequired: boolean;
  readonly causalPass: boolean;
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly hasRequest: boolean;
  readonly hasIr: boolean;
}

export type McpSealedExecutor = (
  entry: SealedEntry,
  params: Readonly<Record<string, BindValue>>,
  call: SealedCall,
) => Promise<Table | readonly Record<string, unknown>[]>;

export interface McpReceiptOptions {
  /** Pre-created append-only receipt ledger (shared externally or across per-request handlers). */
  readonly ledger?: ReceiptLedger;
  /** Genesis anchor hash for a new ledger (defaults to `GENESIS_RECEIPT_HASH`). */
  readonly genesisHash?: string;
  /** Receipt signing algorithm (`"none"`, `"hmac-sha256"`, or `"ed25519"`). */
  readonly algorithm?: ReceiptAlgorithm;
  /** Shared secret key for `"hmac-sha256"` receipts. */
  readonly key?: string | Uint8Array;
  /** WebCrypto Ed25519 private key for `"ed25519"` receipts. */
  readonly privateKey?: CryptoKey;
  /** Ed25519 public key used when verifying `"ed25519"` receipts via `ledger.verifyAsync()`. */
  readonly publicKey?: CryptoKey | Ed25519PublicJwk | string | Uint8Array;
  /** Optional key identifier included in receipt metadata and signatures. */
  readonly keyId?: string;
  /** Maximum retained receipts in the internal ledger (oldest pruned if exceeded). */
  readonly maxEntries?: number;
  /** Optional clock returning ISO-8601 timestamps (defaults to `options.now` or `() => new Date().toISOString()`). */
  readonly clock?: () => string;
  /** Optional callback invoked after each receipt is appended. */
  readonly onReceipt?: (receipt: AnalyticalReceipt) => void;
}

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
  /** Server-owned parameter bindings injected on execution and forbidden in client args. */
  readonly serverParams?: Readonly<Record<string, BindValue>>;
  /** Optional tenant identifier attached to scoped execution metadata and outputs. */
  readonly tenantId?: string;
  /** Additional column redaction list or row-level redaction callback. */
  readonly redact?: readonly string[] | McpRedactFn;
  /** Internal request metadata passed to redaction callbacks (never echoed to clients). */
  readonly meta?: Readonly<Record<string, unknown>>;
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
  /** Custom MCP prompts merged alongside built-in prompts (`explore_model`, `check_governance`, `inspect_verified_queries`). */
  readonly prompts?: readonly McpPromptEntry[];
  /** Pre-verified query repository (VQR) exposed via `list_verified_queries` and `match_verified_query`. */
  readonly verifiedQueries?: readonly VerifiedQueryEntry[];
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  readonly now?: () => string;
  /** Enable SEP-1865 MCP Apps UI capability, `ui://chdf/explorer`, `_meta.ui` annotations, and `chdf_app_drilldown` (default `true`). */
  readonly enableMcpApps?: boolean;
  /** Opt-in cryptographic audit receipts emitting hash-chained ALLOW/REFUSE records and `chdf://receipts/chain` (disabled by default). */
  readonly receipts?: McpReceiptOptions;
  readonly table?: string;
  readonly extraDocs?: CustomDocs;
}

export interface McpServer {
  readonly handleMessage: (message: unknown) => Promise<JsonRpcResponse | null>;
  readonly listTools: () => readonly McpToolDefinition[];
  readonly callTool: (name: string, args?: unknown) => Promise<McpToolResult>;
  readonly listResources: () => readonly McpResource[];
  readonly readResource: (uri: string) => McpResourceContent;
  readonly listPrompts: () => readonly McpPromptDefinition[];
  readonly getPrompt: (name: string, args?: unknown) => Promise<McpPromptResult>;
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
  /** Optional RFC 9728 OAuth 2.1 protected-resource metadata configuration. */
  readonly oauth?: McpOAuthOptions;
  /** Optional request authorization hook; returning a `Response` short-circuits, returning `McpAuthContext` isolates the request. */
  readonly authorize?: (
    request: Request,
  ) => Promise<void | undefined | Response | McpAuthContext> | void | undefined | Response | McpAuthContext;
}

export type LlmProvider = "openai" | "anthropic" | "gemini";

export interface LlmToolsOptions {
  readonly provider?: LlmProvider;
  readonly policy?: RequestPolicy;
  readonly table?: string;
  readonly tools?: readonly string[];
  readonly allowSafePlans?: boolean;
}

export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: readonly (string | number)[];
}

export type StandardSchemaResult<T> =
  | { readonly value: T; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaIssue[] };

export interface StandardJsonSchemaV1<T = Record<string, unknown>> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: "chdf";
    readonly validate: (value: unknown) => StandardSchemaResult<T>;
    readonly jsonSchema: {
      readonly input: (options?: { readonly target?: string }) => Record<string, unknown>;
      readonly output: (options?: { readonly target?: string }) => Record<string, unknown>;
    };
  };
}

export interface AiToolModelOutput {
  readonly type: "json";
  readonly value: Record<string, unknown>;
}

export interface AiTool<TInput = Record<string, unknown>, TOutput = Record<string, unknown>> {
  readonly description: string;
  readonly inputSchema: StandardJsonSchemaV1<TInput>;
  readonly execute: (args: TInput, callOptions?: unknown) => Promise<TOutput>;
  readonly toModelOutput: (output: TOutput) => AiToolModelOutput;
  readonly needsApproval: (args: TInput) => Promise<boolean>;
}

export interface AiToolsOptions extends Omit<LlmToolsOptions, "provider"> {
  /** Soft scan row threshold: `needsApproval(args)` returns `true` when `EXPLAIN ESTIMATE` exceeds this. */
  readonly softScanRows?: number | bigint;
  /** Soft scan byte threshold: `needsApproval(args)` returns `true` when `EXPLAIN ESTIMATE` exceeds this. */
  readonly softScanBytes?: number | bigint;
  /** Max preview rows kept inside `toModelOutput()` (default `10`). */
  readonly modelPreviewRows?: number;
  readonly conn?: Connection<any, any>;
  readonly catalog?: Catalog<any, any> | CatalogSnapshot;
  readonly requireCausal?: boolean;
  readonly maxScanRows?: number | bigint;
  readonly maxScanBytes?: number | bigint;
  readonly maxRows?: number;
  readonly redactColumns?: readonly string[];
  readonly allowFunctions?: readonly string[];
  readonly verifiedQueries?: readonly VerifiedQueryEntry[];
  readonly serverParams?: Readonly<Record<string, BindValue>>;
  readonly tenantId?: string;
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
const DEFAULT_SERVER_VERSION = "0.5.0-beta.0";
const SUPPORTED_PROTOCOLS = ["2026-07-28", "2025-11-25", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL = SUPPORTED_PROTOCOLS[0];
const DEFAULT_MAX_ROWS = 100;
const DEFAULT_SAMPLE_LIMIT = 20;
const DEFAULT_MODEL_PREVIEW_ROWS = 10;
const READ_ONLY_TOOL_ANNOTATIONS: McpToolAnnotations = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
const MCP_APP_EXPLORER_TOOL_META = Object.freeze({
  ui: Object.freeze({ resourceUri: MCP_APP_EXPLORER_URI }),
});
const MCP_APP_DRILLDOWN_TOOL_META = Object.freeze({
  ui: Object.freeze({ visibility: Object.freeze(["app"] as const), resourceUri: MCP_APP_EXPLORER_URI }),
});
const SAFE_DRILLDOWN_COL_RE = /^[A-Za-z_][A-Za-z0-9_$.]*$/;
const isModelVisibleTool = (def: McpToolDefinition): boolean => {
  const vis = def._meta?.ui?.visibility;
  return !vis || vis.includes("model");
};
const isDrilldownScalar = (v: unknown): v is string | number | boolean | null =>
  v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
const OAUTH_WELL_KNOWN_PREFIX = "/.well-known/oauth-protected-resource";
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

function collectPlanTables(plan: { readonly root: unknown }): readonly { readonly database: string; readonly table: string }[] {
  const out: { readonly database: string; readonly table: string }[] = [];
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
      out.push({ database: String(node["database"] ?? ""), table: String(node["table"] ?? "") });
    } else if (node.kind === "view") {
      out.push({ database: String(node["database"] ?? ""), table: String(node["name"] ?? "") });
    }
    for (const v of Object.values(node)) {
      if (v !== null && typeof v === "object") stack.push(v);
    }
  }
  return out;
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

// ---- Tenant Isolation & Policy Merging ---------------------------------------------------------

function intersectStringLists(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!a) return b ? [...b] : undefined;
  if (!b) return [...a];
  const bSet = new Set(b);
  return a.filter((item) => bSet.has(item));
}

function hasAnyRequiredFilters(rf: RequestPolicy["requiredFilters"]): boolean {
  if (rf === undefined) return false;
  if (Array.isArray(rf)) return rf.length > 0;
  return Object.values(rf).some((v) => Array.isArray(v) && v.length > 0);
}

function hasRequiredFiltersForTable(
  rf: RequestPolicy["requiredFilters"],
  database: string,
  table: string,
): boolean {
  if (rf === undefined) return false;
  if (Array.isArray(rf)) return rf.length > 0;
  const full = `${database}.${table}`;
  const check = (key: string): boolean => {
    if (!Object.hasOwn(rf, key)) return false;
    const list = (rf as Record<string, unknown>)[key];
    return Array.isArray(list) && list.length > 0;
  };
  return check("*") || check(full) || check(table);
}

function mergeRequiredFilters(
  base: RequestPolicy["requiredFilters"],
  override: RequestPolicy["requiredFilters"],
  _knownTables: readonly string[],
): RequestPolicy["requiredFilters"] {
  if (!base) return override;
  if (!override) return base;
  if (Array.isArray(base) && Array.isArray(override)) {
    return Object.freeze([...base, ...override]);
  }
  const toMap = (filters: NonNullable<RequestPolicy["requiredFilters"]>): Map<string, unknown[]> => {
    const map = new Map<string, unknown[]>();
    if (Array.isArray(filters)) {
      if (filters.length > 0) map.set("*", [...filters]);
    } else {
      for (const [k, v] of Object.entries(filters)) {
        if (!FORBIDDEN_KEYS.has(k) && Array.isArray(v)) map.set(k, [...v]);
      }
    }
    return map;
  };
  const baseMap = toMap(base);
  const overrideMap = toMap(override);
  const out: Record<string, readonly unknown[]> = {};
  for (const key of new Set([...baseMap.keys(), ...overrideMap.keys()])) {
    out[key] = Object.freeze([...(baseMap.get(key) ?? []), ...(overrideMap.get(key) ?? [])]);
  }
  return Object.freeze(out) as RequestPolicy["requiredFilters"];
}

function pickStricterWindow(
  a: RequestPolicy["maxWindow"],
  b: RequestPolicy["maxWindow"],
): RequestPolicy["maxWindow"] {
  if (a === undefined) return b;
  if (b === undefined) return a;
  try {
    const aNs = BigInt(fixedDuration(a).ns);
    const bNs = BigInt(fixedDuration(b).ns);
    return bNs < aNs ? b : a;
  } catch {
    // Fail closed if a duration cannot be compared.
    return a;
  }
}

function mergeRequestPolicies(
  base: RequestPolicy | undefined,
  override: RequestPolicy | undefined,
  knownTables: readonly string[] = [],
): RequestPolicy | undefined {
  if (!base) return override;
  if (!override) return base;
  const pickMin = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined ? b : b === undefined ? a : Math.min(a, b);
  const merged: Record<string, unknown> = {};
  const setList = (key: keyof RequestPolicy, val: readonly string[] | undefined): void => {
    if (val !== undefined) merged[key] = Object.freeze(val);
  };
  setList("allowTables", intersectStringLists(base.allowTables, override.allowTables));
  setList("allowMeasures", intersectStringLists(base.allowMeasures, override.allowMeasures));
  setList("allowDimensions", intersectStringLists(base.allowDimensions, override.allowDimensions));
  setList("allowFilterDimensions", intersectStringLists(base.allowFilterDimensions, override.allowFilterDimensions));
  setList("allowGroupDimensions", intersectStringLists(base.allowGroupDimensions, override.allowGroupDimensions));
  setList("allowRelations", intersectStringLists(base.allowRelations, override.allowRelations));
  const requiredFilters = mergeRequiredFilters(base.requiredFilters, override.requiredFilters, knownTables);
  if (requiredFilters !== undefined) merged["requiredFilters"] = requiredFilters;
  if (base.requireTimeRange || override.requireTimeRange) merged["requireTimeRange"] = true;
  const maxWindow = pickStricterWindow(base.maxWindow, override.maxWindow);
  if (maxWindow !== undefined) merged["maxWindow"] = maxWindow;
  const maxLimit = pickMin(base.maxLimit, override.maxLimit);
  if (maxLimit !== undefined) merged["maxLimit"] = maxLimit;
  const maxGroupBy = pickMin(base.maxGroupBy, override.maxGroupBy);
  if (maxGroupBy !== undefined) merged["maxGroupBy"] = maxGroupBy;
  const maxHops = pickMin(base.maxHops, override.maxHops);
  if (maxHops !== undefined) merged["maxHops"] = maxHops;
  const maxWhereClauses = pickMin(base.maxWhereClauses, override.maxWhereClauses);
  if (maxWhereClauses !== undefined) merged["maxWhereClauses"] = maxWhereClauses;
  return Object.freeze(merged) as RequestPolicy;
}

function collectKnownModelTables(options: McpServerOptions): readonly string[] {
  const tables = new Set<string>();
  const addModel = (m: SemanticModel<any, any> | undefined): void => {
    if (!m || !isSemanticModelLike(m)) return;
    for (const td of m.describe().tables) {
      tables.add(`${td.database}.${td.table}`);
    }
  };
  addModel(options.model);
  if (options.models && isPlain(options.models)) {
    for (const m of Object.values(options.models)) addModel(m);
  }
  return [...tables];
}

function hasAuthContextOverrides(ctx: McpAuthContext): boolean {
  return (
    ctx.policy !== undefined ||
    ctx.serverParams !== undefined ||
    ctx.conn !== undefined ||
    ctx.tenantId !== undefined ||
    ctx.redact !== undefined ||
    ctx.meta !== undefined
  );
}

function mergeAuthServerOptions(base: McpServerOptions, authCtx: McpAuthContext): McpServerOptions {
  if (authCtx.serverParams !== undefined) {
    if (!isPlain(authCtx.serverParams)) fail("E-TYPE", "McpAuthContext.serverParams must be a plain object.");
    assertNoForbiddenKeys(authCtx.serverParams, "auth.serverParams");
  }
  if (authCtx.tenantId !== undefined && typeof authCtx.tenantId !== "string") {
    fail("E-TYPE", "McpAuthContext.tenantId must be a string.");
  }
  if (authCtx.meta !== undefined && !isPlain(authCtx.meta)) {
    fail("E-TYPE", "McpAuthContext.meta must be a plain object.");
  }
  const knownTables = collectKnownModelTables(base);
  const mergedPolicy = mergeRequestPolicies(base.policy, authCtx.policy, knownTables);
  const mergedRedactCols = [
    ...(base.redactColumns ?? []),
    ...(Array.isArray(base.redact) ? base.redact : []),
    ...(Array.isArray(authCtx.redact) ? authCtx.redact : []),
  ];
  const baseRedactFn = typeof base.redact === "function" ? base.redact : undefined;
  const authRedactFn = typeof authCtx.redact === "function" ? authCtx.redact : undefined;
  const mergedRedactFn: McpRedactFn | undefined =
    baseRedactFn && authRedactFn
      ? (rows, ctx) => authRedactFn(baseRedactFn(rows, ctx), ctx)
      : (authRedactFn ?? baseRedactFn);
  const mergedServerParams =
    base.serverParams || authCtx.serverParams
      ? Object.freeze({ ...(base.serverParams ?? {}), ...(authCtx.serverParams ?? {}) })
      : undefined;
  const mergedMeta =
    base.meta || authCtx.meta
      ? Object.freeze({ ...(base.meta ?? {}), ...(authCtx.meta ?? {}) })
      : undefined;

  return {
    ...base,
    ...(authCtx.conn !== undefined ? { conn: authCtx.conn } : {}),
    ...(mergedPolicy !== undefined ? { policy: mergedPolicy } : {}),
    ...(mergedServerParams !== undefined ? { serverParams: mergedServerParams } : {}),
    ...(authCtx.tenantId !== undefined ? { tenantId: authCtx.tenantId } : {}),
    ...(mergedRedactCols.length > 0 ? { redactColumns: [...new Set(mergedRedactCols)] } : {}),
    ...(mergedRedactFn !== undefined ? { redact: mergedRedactFn } : {}),
    ...(mergedMeta !== undefined ? { meta: mergedMeta } : {}),
  };
}

// ---- Verified Query Repository (VQR) -----------------------------------------------------------

const VQR_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from",
  "get", "how", "in", "is", "it", "me", "of", "on", "or", "show",
  "the", "to", "what", "which", "with",
]);

function tokenizeVqrText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((tok) => tok.length > 1 && !VQR_STOP_WORDS.has(tok));
}

function scoreVqrEntry(
  entry: VerifiedQueryEntry,
  queryText: string,
  queryTokens: readonly string[],
): number {
  const qNorm = queryText.trim().toLowerCase();
  const eNorm = entry.question.trim().toLowerCase();
  if (!qNorm) return 1;
  let score = 0;
  if (eNorm === qNorm) score += 100;
  else if (eNorm.includes(qNorm) || qNorm.includes(eNorm)) score += 10;
  const qFieldTokens = new Set(tokenizeVqrText(entry.question));
  const idTokens = new Set(tokenizeVqrText(entry.id));
  const tagTokens = new Set((entry.tags ?? []).flatMap(tokenizeVqrText));
  const descTokens = new Set(tokenizeVqrText(entry.description ?? ""));
  for (const tok of queryTokens) {
    if (qFieldTokens.has(tok)) score += 3;
    if (tagTokens.has(tok)) score += 4;
    if (idTokens.has(tok)) score += 2;
    if (descTokens.has(tok)) score += 1;
  }
  return score;
}

/**
 * Evaluate a Verified Query Repository (VQR) suite offline or against a catalog/model:
 * checks canonical safe-IR / SemanticModel compilation, pinned `planHash` equality, and `checkCausal()` invariants.
 * Never throws on individual query evaluation failures; returns structured pass/fail diagnostics.
 */
export function evaluateVerifiedQueries(
  entries: readonly VerifiedQueryEntry[],
  options: {
    readonly catalog?: Catalog<any, any> | CatalogSnapshot;
    readonly conn?: Connection<any, any>;
    readonly model?: SemanticModel<any, any>;
    readonly models?: Readonly<Record<string, SemanticModel<any, any>>>;
    readonly policy?: RequestPolicy;
    readonly allowFunctions?: readonly string[];
    readonly requireCausal?: boolean;
    readonly maxNodes?: number;
    readonly maxDepth?: number;
  } = {},
): readonly EvaluatedVerifiedQuery[] {
  if (!Array.isArray(entries)) fail("E-TYPE", "verifiedQueries must be an array of VerifiedQueryEntry objects.");
  const allowFunctions = options.allowFunctions ?? [];
  const requireCausal = options.requireCausal === true;

  const modelsMap = new Map<string, SemanticModel<any, any>>();
  if (options.model) modelsMap.set("default", options.model);
  if (options.models && isPlain(options.models)) {
    for (const [name, m] of Object.entries(options.models)) {
      if (!FORBIDDEN_KEYS.has(name)) modelsMap.set(name, m);
    }
  }
  const modelNames = [...modelsMap.keys()];
  const defaultModel = modelsMap.get("default") ?? (modelNames.length === 1 ? modelsMap.get(modelNames[0]!) : undefined);

  const catHandle = options.conn
    ? (options.conn as unknown as { readonly frame?: (plan: unknown) => Frame<any> })
    : options.catalog
      ? isCatalogLike(options.catalog)
        ? (options.catalog as unknown as { readonly frame?: (plan: unknown) => Frame<any> })
        : isSnapshotLike(options.catalog)
          ? (buildCatalog(options.catalog) as unknown as { readonly frame?: (plan: unknown) => Frame<any> })
          : fail("E-TYPE", "catalog must be a Catalog or CatalogSnapshot.")
      : undefined;

  const seenIds = new Set<string>();
  const results: EvaluatedVerifiedQuery[] = [];

  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (!isPlain(raw)) {
      fail("E-TYPE", `verifiedQueries[${i}] must be a plain VerifiedQueryEntry object.`);
    }
    assertNoForbiddenKeys(raw, `verifiedQueries[${i}]`);
    const id = raw["id"];
    const question = raw["question"];
    if (typeof id !== "string" || !id.trim()) fail("E-TYPE", `verifiedQueries[${i}].id must be a non-empty string.`);
    if (typeof question !== "string" || !question.trim()) fail("E-TYPE", `verifiedQueries[${i}].question must be a non-empty string.`);
    if (seenIds.has(id)) fail("E-DUPCOL", `Duplicate verified query id ${JSON.stringify(id)}.`);
    seenIds.add(id);

    const entry = raw as unknown as VerifiedQueryEntry;
    const tags = Array.isArray(entry.tags)
      ? entry.tags.filter((tg): tg is string => typeof tg === "string")
      : [];
    const pinnedPlanHash = typeof entry.planHash === "string" && entry.planHash.trim() ? entry.planHash.trim() : null;
    const causalRequired = entry.causal === true || (requireCausal && entry.causal !== false);
    const hasRequest = entry.request !== undefined;
    const hasIr = entry.ir !== undefined;
    const errors: string[] = [];

    let computedHash: string | null = null;
    let causalOut: EvaluatedVerifiedQuery["causal"] = null;

    if (hasIr && hasRequest) {
      errors.push("Specify either `ir` or `request`, not both.");
    } else if (hasIr) {
      try {
        const plan = loadPlan(entry.ir, {
          mode: "safe",
          allowFunctions,
          ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
          ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
        });
        if (options.policy?.allowTables) assertPlanTablesAllowed(plan, options.policy.allowTables);
        computedHash = planHash(plan);
        if (catHandle && typeof catHandle.frame === "function") {
          const boundFrame = catHandle.frame(plan);
          if (typeof boundFrame.checkCausal === "function") {
            const cert = boundFrame.checkCausal();
            causalOut = {
              ok: cert.ok,
              violations: toJsonSafe(cert.violations) as readonly unknown[],
              opaque: toJsonSafe(cert.opaque) as readonly unknown[],
            };
          }
        } else {
          const { certificate } = checkCausalPlan(plan.root, () => ({ cols: [], facts: NONE }));
          causalOut = {
            ok: certificate.ok,
            violations: toJsonSafe(certificate.violations) as readonly unknown[],
            opaque: toJsonSafe(certificate.opaque) as readonly unknown[],
          };
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    } else if (hasRequest) {
      try {
        if (!isPlain(entry.request)) fail("E-TYPE", "request must be a plain object.");
        const targetModel = entry.model ? modelsMap.get(entry.model) : defaultModel;
        if (!targetModel) {
          fail(
            "E-CAPABILITY",
            entry.model
              ? `Unknown semantic model ${JSON.stringify(entry.model)} for verified query ${JSON.stringify(id)}.`
              : `No semantic model configured to compile verified query ${JSON.stringify(id)}.`,
          );
        }
        const validation = safeValidateRequest(targetModel, entry.request, options.policy);
        if (!validation.ok) {
          const details = validation.errors.map((e) => e.message).join("; ");
          fail("E-IR", `AnalyticalRequest validation failed: ${details}`);
        }
        const frame = fromRequest(targetModel, validation.value, options.policy);
        computedHash = planHash(frame.toIR());
        if (typeof frame.checkCausal === "function") {
          const cert = frame.checkCausal();
          causalOut = {
            ok: cert.ok,
            violations: toJsonSafe(cert.violations) as readonly unknown[],
            opaque: toJsonSafe(cert.opaque) as readonly unknown[],
          };
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    const planHashMatch =
      pinnedPlanHash === null
        ? null
        : computedHash !== null
          ? computedHash === pinnedPlanHash
          : false;
    if (pinnedPlanHash !== null && computedHash !== null && computedHash !== pinnedPlanHash) {
      errors.push(`planHash mismatch: expected ${pinnedPlanHash}, got ${computedHash}.`);
    }

    const causalPass = !causalRequired || (causalOut !== null && causalOut.ok);
    if (causalRequired && causalOut !== null && !causalOut.ok) {
      const reasons = (causalOut.violations as { reason?: string }[])
        .map((v) => v?.reason)
        .filter((r): r is string => Boolean(r));
      errors.push(`Causal check failed: ${reasons.join("; ") || "non-causal or opaque node detected"}.`);
    } else if (causalRequired && causalOut === null && errors.length === 0) {
      errors.push("Causal check could not be evaluated (no IR or request compiled).");
    }

    results.push(
      Object.freeze({
        id,
        question,
        ...(entry.model ? { model: entry.model } : {}),
        tags: Object.freeze(tags),
        ...(entry.description ? { description: entry.description } : {}),
        planHash: computedHash ?? pinnedPlanHash,
        pinnedPlanHash,
        planHashMatch,
        causal: causalOut ? Object.freeze(causalOut) : null,
        causalRequired,
        causalPass,
        ok: errors.length === 0 && (planHashMatch === null || planHashMatch) && causalPass,
        errors: Object.freeze(errors),
        hasRequest,
        hasIr,
      }),
    );
  }

  return Object.freeze(results);
}

// ---- Tool Schema Definitions -------------------------------------------------------------------

function buildToolDefinitions(ctx: {
  readonly hasModels: boolean;
  readonly modelNames: readonly string[];
  readonly allowSafePlans: boolean;
  readonly hasManifest: boolean;
  readonly sealedAliases: readonly string[];
  readonly hasVerifiedQueries: boolean;
  readonly enableMcpApps: boolean;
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
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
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
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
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
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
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
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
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
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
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
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      ...(ctx.enableMcpApps ? { _meta: MCP_APP_EXPLORER_TOOL_META } : {}),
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
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      ...(ctx.enableMcpApps ? { _meta: MCP_APP_EXPLORER_TOOL_META } : {}),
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
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      ...(ctx.enableMcpApps ? { _meta: MCP_APP_EXPLORER_TOOL_META } : {}),
    });
  }

  if (ctx.hasVerifiedQueries) {
    defs.push({
      name: "list_verified_queries",
      description: "List pre-verified golden queries (VQR) with pinned planHash, causal certification status, model, and tags.",
      inputSchema: {
        type: "object",
        properties: {
          tag: { type: "string", description: "Optional tag filter." },
          model: { type: "string", description: "Optional semantic model filter." },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    });
    defs.push({
      name: "match_verified_query",
      description: "Find the closest pre-verified query (VQR) matching a natural-language analytical question before writing an ad-hoc query.",
      inputSchema: {
        type: "object",
        properties: {
          question: { type: "string", description: "Natural-language analytical question." },
          tag: { type: "string", description: "Optional tag filter." },
          model: { type: "string", description: "Optional semantic model filter." },
          limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum matches to return (default 5)." },
        },
        required: ["question"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    });
  }

  if (ctx.enableMcpApps) {
    defs.push({
      name: "chdf_app_drilldown",
      description:
        "App-only proof-carrying drilldown for `ui://chdf/explorer`, enforced by the identical per-request tenant RequestPolicy, redaction, causality, and budget circuit breakers.",
      inputSchema: {
        type: "object",
        properties: {
          source: {
            type: "string",
            enum: ["semantic", "sealed", "safe_plan"],
            description: "Query backend matching the originating tool call.",
          },
          model: { type: "string", description: "Optional semantic model name." },
          request: { type: "object", description: "Originating AnalyticalRequest JSON object for semantic drilldown." },
          query: { type: "string", description: "Sealed query alias or hash for sealed drilldown." },
          params: { type: "object", description: "Typed parameters for sealed drilldown.", additionalProperties: true },
          plan: { type: "object", description: "Canonical chdf IR Plan for safe-mode drilldown." },
          dimension: { type: "string", description: "Dimension or column name to filter with an L8-parameterized equality predicate." },
          value: { description: "Scalar filter value (string, number, boolean, or null)." },
          filter: { type: "object", description: "Optional additional scalar equality filters (`{ col: scalar }`).", additionalProperties: true },
          limit: { type: "integer", minimum: 1, maximum: ctx.maxRows, description: `Maximum rows to return (capped at ${ctx.maxRows}).` },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      _meta: MCP_APP_DRILLDOWN_TOOL_META,
    });
  }

  return defs;
}

function buildBuiltInPrompts(ctx: {
  readonly modelNames: readonly string[];
  readonly hasVerifiedQueries: boolean;
}): McpPromptEntry[] {
  const modelHint = ctx.modelNames.length > 0 ? ` Registered models: ${ctx.modelNames.join(", ")}.` : "";
  return [
    {
      name: "explore_model",
      description: "Inspect catalog schema, semantic measures/dimensions, and sample values before writing a query.",
      arguments: [
        { name: "table", description: "Optional table name (`db.table`) to inspect.", required: false },
        { name: "model", description: "Optional semantic model name.", required: false },
      ],
      render: (args) => {
        const target = args["table"] ? ` table \`${args["table"]}\`` : " available tables";
        const modelClause = args["model"] ? ` using model \`${args["model"]}\`` : "";
        return {
          description: "Guided chdf schema & semantic model exploration.",
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Explore${target}${modelClause}.${modelHint} Call \`list_tables\` and \`describe_table\` first, then sample key categorical columns with \`sample_column_values\` before proposing a query.`,
              },
            },
          ],
        };
      },
    },
    {
      name: "check_governance",
      description: "Review causal look-ahead guarantees (`checkCausal()`), proof ledger (`ledger()`), advisories, and redaction policy.",
      arguments: [
        { name: "table", description: "Optional table name (`db.table`) to audit.", required: false },
        { name: "question", description: "Analytical question or query summary to verify.", required: false },
      ],
      render: (args) => {
        const focus = args["question"] ? ` for: ${args["question"]}` : args["table"] ? ` on \`${args["table"]}\`` : "";
        return {
          description: "Governance and causality audit checklist.",
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Audit governance and causal safety${focus}. Verify \`causal.ok\`, inspect every \`ledger.entries\` verdict (\`assumed\` / \`opaque\`), check \`advisories\` and \`redactedColumns\`, and confirm \`policy.allowTables\` and scan budgets are respected.`,
              },
            },
          ],
        };
      },
    },
    {
      name: "inspect_verified_queries",
      description: "Check the Verified Query Repository (VQR) for an existing pinned query before drafting a new one.",
      arguments: [
        { name: "question", description: "Optional natural-language question to match.", required: false },
        { name: "tag", description: "Optional tag filter.", required: false },
      ],
      render: (args) => {
        const detail = ctx.hasVerifiedQueries
          ? args["question"]
            ? `Call \`match_verified_query\` with question=${JSON.stringify(args["question"])}${args["tag"] ? ` and tag=${JSON.stringify(args["tag"])}` : ""}.`
            : "Call `list_verified_queries` to inspect approved queries, their pinned `planHash`, and causal status."
          : "No verified queries are registered on this server yet; configure `verifiedQueries` or run `chdf eval` to curate a VQR suite.";
        return {
          description: "VQR lookup before ad-hoc query generation.",
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: detail,
              },
            },
          ],
        };
      },
    },
  ];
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
  const enableMcpApps = options.enableMcpApps !== false;
  const effectivePolicy = buildEffectivePolicy(options.policy, maxRows);

  const receiptOpts = options.receipts;
  if (receiptOpts !== undefined && !isPlain(receiptOpts as unknown)) {
    fail("E-TYPE", "createMcpServer({ receipts }) must be a plain object.");
  }
  const receiptLedger: ReceiptLedger | undefined = receiptOpts
    ? (receiptOpts.ledger ??
      createReceiptLedger({
        ...(receiptOpts.genesisHash !== undefined ? { genesisHash: receiptOpts.genesisHash } : {}),
        ...(receiptOpts.algorithm !== undefined ? { algorithm: receiptOpts.algorithm } : {}),
        ...(receiptOpts.key !== undefined ? { key: receiptOpts.key } : {}),
        ...(receiptOpts.privateKey !== undefined ? { privateKey: receiptOpts.privateKey } : {}),
        ...(receiptOpts.publicKey !== undefined ? { publicKey: receiptOpts.publicKey } : {}),
        ...(receiptOpts.keyId !== undefined ? { keyId: receiptOpts.keyId } : {}),
        ...(receiptOpts.maxEntries !== undefined ? { maxEntries: receiptOpts.maxEntries } : {}),
      }))
    : undefined;
  const receiptClock: () => string = receiptOpts?.clock ?? options.now ?? (() => new Date().toISOString());
  const onReceipt = receiptOpts?.onReceipt;
  if (onReceipt !== undefined && typeof onReceipt !== "function") {
    fail("E-TYPE", "createMcpServer({ receipts: { onReceipt } }) must be a function.");
  }
  interface McpAuditMeta {
    readonly params?: unknown;
    readonly rows?: unknown;
    readonly asOf?: string;
    readonly settings?: unknown;
    readonly ledger?: unknown;
  }
  const auditMetaMap = new WeakMap<object, McpAuditMeta>();
  const compactReceiptSummary = (receipt: AnalyticalReceipt): Readonly<Record<string, unknown>> => ({
    receiptHash: receipt.receiptHash,
    prevHash: receipt.prevHash,
    payloadHash: receipt.payloadHash,
    algorithm: receipt.algorithm,
    signed: receipt.signature !== undefined,
    issuedAt: receipt.issuedAt,
    ...(receipt.keyId !== undefined ? { keyId: receipt.keyId } : {}),
    ...(receipt.signature !== undefined ? { signature: receipt.signature } : {}),
  });

  const AUDITED_RECEIPT_TOOLS = new Set([
    "query_semantic_model",
    "run_sealed_query",
    "query_safe_plan",
    "chdf_app_drilldown",
  ]);
  const recordToolReceipt = async (
    toolName: string,
    decision: "ALLOW" | "REFUSE",
    args: unknown,
    resultOrError: Record<string, unknown>,
  ): Promise<AnalyticalReceipt | undefined> => {
    if (!receiptLedger || !AUDITED_RECEIPT_TOOLS.has(toolName)) return undefined;
    const payload: Record<string, unknown> = { tool: toolName, decision };
    if (decision === "ALLOW") {
      const meta = auditMetaMap.get(resultOrError);
      if (typeof resultOrError["model"] === "string") payload["model"] = resultOrError["model"];
      if (typeof resultOrError["query"] === "string") payload["query"] = resultOrError["query"];
      if (typeof resultOrError["hash"] === "string") payload["queryHash"] = resultOrError["hash"];
      if (typeof resultOrError["planHash"] === "string") payload["planHash"] = resultOrError["planHash"];
      if (typeof resultOrError["sql"] === "string") payload["sqlHash"] = sha256Hex(resultOrError["sql"]);
      if (meta && meta.params !== undefined) payload["paramsHash"] = hashPayload(meta.params);
      if (meta && meta.rows !== undefined) payload["rowsHash"] = hashPayload(meta.rows);
      if (meta && meta.asOf !== undefined) payload["asOf"] = meta.asOf;
      if (meta && meta.settings !== undefined) payload["settingsHash"] = hashPayload(meta.settings);
      if (meta && meta.ledger !== undefined && meta.ledger !== null) payload["ledgerHash"] = hashPayload(meta.ledger);
      if (typeof resultOrError["rowCount"] === "number") payload["rowCount"] = resultOrError["rowCount"];
      if (typeof resultOrError["truncated"] === "boolean") payload["truncated"] = resultOrError["truncated"];
      if (Array.isArray(resultOrError["redactedColumns"])) {
        payload["redactedColumns"] = resultOrError["redactedColumns"].filter((c) => typeof c === "string");
      }
      if (isPlain(resultOrError["causal"]) && typeof resultOrError["causal"]["ok"] === "boolean") {
        payload["causalOk"] = resultOrError["causal"]["ok"];
      }
      if (isPlain(resultOrError["drilldown"])) {
        const dd = resultOrError["drilldown"];
        payload["drilldown"] = toJsonSafe({
          ...(typeof dd["source"] === "string" ? { source: dd["source"] } : {}),
          ...(Array.isArray(dd["appliedFilters"])
            ? { filterColumns: dd["appliedFilters"].map((f) => (isPlain(f) && typeof f["col"] === "string" ? f["col"] : "")).filter(Boolean) }
            : {}),
        });
      }
    } else {
      if (typeof resultOrError["code"] === "string") payload["errorCode"] = resultOrError["code"];
      if (typeof resultOrError["message"] === "string") payload["reason"] = resultOrError["message"].slice(0, 500);
      if (isPlain(args)) {
        if (Object.hasOwn(args, "model") && typeof args["model"] === "string") payload["model"] = args["model"];
        if (Object.hasOwn(args, "query") && typeof args["query"] === "string") payload["query"] = args["query"];
        if (Object.hasOwn(args, "source") && typeof args["source"] === "string") payload["source"] = args["source"];
      }
    }
    const receipt = await receiptLedger.appendAsync({
      payload,
      issuedAt: receiptClock(),
      decision,
      tool: toolName,
      ...(tenantId !== undefined ? { tenantId } : {}),
    });
    if (onReceipt) {
      try {
        onReceipt(receipt);
      } catch {
        // Keep audit callback failures from breaking tool responses.
      }
    }
    return receipt;
  };

  const serverParams = options.serverParams;
  if (serverParams !== undefined) {
    if (!isPlain(serverParams)) fail("E-TYPE", "serverParams must be a plain object.");
    assertNoForbiddenKeys(serverParams, "serverParams");
  }
  const tenantId = options.tenantId;
  if (tenantId !== undefined && typeof tenantId !== "string") fail("E-TYPE", "tenantId must be a string.");
  const tenantMeta = options.meta;
  const redactFn = typeof options.redact === "function" ? options.redact : undefined;
  const redactColsInput = [
    ...(options.redactColumns ?? []),
    ...(Array.isArray(options.redact) ? options.redact : []),
  ];

  const redactSet = new Set<string>(
    redactColsInput.map((c) => {
      if (typeof c !== "string" || !c.trim()) fail("E-TYPE", "redactColumns entries must be non-empty strings.");
      return c.trim();
    }),
  );

  const redactLeafSet = new Set<string>();
  for (const entry of redactSet) {
    const lastDot = entry.lastIndexOf(".");
    redactLeafSet.add(lastDot >= 0 ? entry.slice(lastDot + 1) : entry);
  }

  const isRedacted = (colName: string, database?: string, table?: string): boolean => {
    if (redactSet.size === 0) return false;
    const dot = colName.lastIndexOf(".");
    const leaf = dot >= 0 ? colName.slice(dot + 1) : colName;
    if (redactSet.has(colName) || (leaf !== colName && redactSet.has(leaf))) return true;
    if (table && (redactSet.has(`${table}.${colName}`) || (leaf !== colName && redactSet.has(`${table}.${leaf}`)))) return true;
    if (database && table && (redactSet.has(`${database}.${table}.${colName}`) || (leaf !== colName && redactSet.has(`${database}.${table}.${leaf}`)))) return true;
    return false;
  };

  type RedactTarget = { readonly database?: string; readonly table?: string };

  const isRedactedForTargets = (
    colName: string,
    targets?: readonly RedactTarget[],
    opaqueSource = false,
  ): boolean => {
    if (redactSet.size === 0) return false;
    if (isRedacted(colName)) return true;
    if (targets) {
      for (const t of targets) {
        if (isRedacted(colName, t.database, t.table)) return true;
      }
    }
    if (opaqueSource) {
      const dot = colName.lastIndexOf(".");
      const leaf = dot >= 0 ? colName.slice(dot + 1) : colName;
      if (redactLeafSet.has(colName) || redactLeafSet.has(leaf)) return true;
    }
    return false;
  };

  const redactRows = (
    rows: Record<string, unknown>[],
    targets?: readonly RedactTarget[],
    opaqueSource = false,
  ): { readonly rows: Record<string, unknown>[]; readonly redactedColumns: string[] } => {
    if (rows.length === 0) return { rows, redactedColumns: [] };
    let curRows = rows;
    const hit = new Set<string>();
    if (redactSet.size > 0) {
      curRows = rows.map((row) => {
        let changed = false;
        const copy: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) {
          if (isRedactedForTargets(k, targets, opaqueSource)) {
            copy[k] = "[REDACTED]";
            hit.add(k);
            changed = true;
          } else {
            copy[k] = v;
          }
        }
        return changed ? copy : row;
      });
    }
    if (redactFn) {
      const primary = targets && targets.length === 1 ? targets[0] : undefined;
      const customOut = redactFn(curRows, {
        ...(primary?.database !== undefined ? { database: primary.database } : {}),
        ...(primary?.table !== undefined ? { table: primary.table } : {}),
        ...(tenantId !== undefined ? { tenantId } : {}),
        ...(tenantMeta !== undefined ? { meta: tenantMeta } : {}),
      });
      curRows = customOut.map((r) => toJsonSafe(r) as Record<string, unknown>);
    }
    return { rows: curRows, redactedColumns: [...hit].sort() };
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

  // Validate & evaluate Verified Query Repository (VQR) eagerly (fail closed on pinned hash drift or causal failure).
  const rawVqrEntries = options.verifiedQueries ?? [];
  const evaluatedVqr = rawVqrEntries.length > 0
    ? evaluateVerifiedQueries(rawVqrEntries, {
        ...(options.conn ? { conn: options.conn } : offlineCatalog ? { catalog: offlineCatalog } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.models ? { models: options.models } : {}),
        allowFunctions,
        requireCausal,
        ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
        ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
      })
    : [];
  for (const ev of evaluatedVqr) {
    if (ev.planHashMatch === false) {
      fail("E-IR", `Verified query ${JSON.stringify(ev.id)} planHash mismatch: expected ${ev.pinnedPlanHash}, got ${ev.planHash}.`);
    }
    if (!ev.causalPass) {
      fail("E-LAW", `Verified query ${JSON.stringify(ev.id)} failed causal check: ${ev.errors.join("; ")}`);
    }
  }
  const vqrRecords = rawVqrEntries.map((entry, idx) => ({ entry, eval: evaluatedVqr[idx]! }));
  const isVqrEntryAllowed = (entry: VerifiedQueryEntry): boolean => {
    if (!effectivePolicy.allowTables) return true;
    if (entry.request && isPlain(entry.request) && typeof entry.request["from"] === "string") {
      const fromStr = entry.request["from"];
      const dot = fromStr.indexOf(".");
      if (dot >= 0) {
        return tableAllowed(effectivePolicy.allowTables, fromStr.slice(0, dot), fromStr.slice(dot + 1));
      }
      return tableAllowed(effectivePolicy.allowTables, "", fromStr);
    }
    if (entry.ir !== undefined) {
      try {
        const plan = loadPlan(entry.ir, {
          mode: "safe",
          allowFunctions,
          ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
          ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
        });
        assertPlanTablesAllowed(plan, effectivePolicy.allowTables);
        return true;
      } catch {
        return false;
      }
    }
    return true;
  };
  const hasVerifiedQueries = vqrRecords.length > 0;

  // Register built-in + custom prompts.
  const promptsMap = new Map<string, McpPromptEntry>();
  for (const p of buildBuiltInPrompts({ modelNames, hasVerifiedQueries })) {
    promptsMap.set(p.name, p);
  }
  if (options.prompts !== undefined) {
    if (!Array.isArray(options.prompts)) fail("E-TYPE", "prompts must be an array of McpPromptEntry objects.");
    for (const p of options.prompts) {
      if (!isPlain(p as unknown) && (typeof p !== "object" || p === null)) {
        fail("E-TYPE", "Every prompt entry must be an object.");
      }
      if (typeof p.name !== "string" || !p.name.trim() || FORBIDDEN_KEYS.has(p.name)) {
        fail("E-TYPE", `Invalid prompt name ${JSON.stringify(p.name)}.`);
      }
      if (typeof p.render !== "function") {
        fail("E-TYPE", `Prompt ${JSON.stringify(p.name)} requires a render() function.`);
      }
      promptsMap.set(p.name, p);
    }
  }
  const promptDefs: readonly McpPromptDefinition[] = Object.freeze(
    [...promptsMap.values()].map((p) =>
      Object.freeze({
        name: p.name,
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.arguments !== undefined ? { arguments: Object.freeze([...p.arguments]) } : {}),
      }),
    ),
  );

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
    hasVerifiedQueries,
    enableMcpApps,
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
    opts: { readonly applyLimit?: number; readonly displayLimit?: number; readonly targets?: readonly RedactTarget[] },
  ): Promise<{
    readonly rows: Record<string, unknown>[];
    readonly columns: readonly { readonly name: string; readonly type: string }[];
    readonly compiled: CompiledQuery;
    readonly asOf?: string;
    readonly advisories: readonly unknown[];
    readonly causal: unknown;
    readonly ledger: unknown;
    readonly estimate: Estimate | null;
    readonly rowCount: number;
    readonly truncated: boolean;
    readonly complete: boolean | "unknown";
    readonly redactedColumns: readonly string[];
  }> => {
    const asOf = options.now ? options.now() : undefined;
    const displayLimit = opts.applyLimit ?? opts.displayLimit ?? maxRows;
    let targetFrame = opts.applyLimit !== undefined ? frame.limit(opts.applyLimit + 1) : frame;
    if (serverParams && typeof targetFrame.sql === "function" && typeof targetFrame.bind === "function") {
      const preCompiled = targetFrame.sql(asOf ? { now: asOf } : {});
      const unboundNames = new Set((preCompiled.unbound ?? []).map((u) => String(u.name)));
      const matched: Record<string, BindValue> = {};
      for (const [k, v] of Object.entries(serverParams)) {
        if (unboundNames.has(k)) matched[k] = v;
      }
      if (Object.keys(matched).length > 0) {
        targetFrame = targetFrame.bind(matched as never);
      }
    }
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
    const compiled = attached.sql(asOf ? { now: asOf } : {});
    const advisories = typeof attached.advise === "function" ? attached.advise() : [];
    const ledger = toJsonSafe(typeof attached.ledger === "function" ? attached.ledger() : null);

    let est: Estimate | null = null;
    let checkedEstimate = false;
    if (maxScanRows !== undefined || maxScanBytes !== undefined) {
      est = await attached.estimate();
      checkScanCircuitBreaker(est as Estimate & { bytes?: bigint | number }, maxScanRows, maxScanBytes);
      checkedEstimate = true;
    }

    const budget = buildBudget(maxScanRows, maxScanBytes, displayLimit + 1);
    const tbl = await attached.collect({
      budget,
      ...(checkedEstimate ? { skipEstimate: true } : {}),
    });
    const { rows: rawRows, columns } = serializeTableRows(tbl);
    const hitProbe = rawRows.length > displayLimit;
    const metaComplete = tbl.meta.complete;
    const truncated = hitProbe || metaComplete === false;
    const complete: boolean | "unknown" = truncated ? false : metaComplete;
    const boundedRows = hitProbe ? rawRows.slice(0, displayLimit) : rawRows;
    const { rows, redactedColumns } = redactRows(boundedRows, opts.targets);
    return {
      rows,
      columns,
      compiled,
      ...(asOf !== undefined ? { asOf } : {}),
      advisories,
      causal: causalCert ? toJsonSafe(causalCert) : null,
      ledger,
      estimate: est,
      rowCount: rows.length,
      truncated,
      complete,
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
    const limitCap = effectivePolicy.maxLimit !== undefined ? Math.min(maxRows, effectivePolicy.maxLimit) : maxRows;
    const effectiveLimit = Math.min(reqLimit, limitCap);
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
    if (hasRequiredFiltersForTable(effectivePolicy.requiredFilters, database, table)) {
      fail("E-ROLE", `sample_column_values is not permitted on "${database}.${table}" while policy.requiredFilters is active; use query_semantic_model.`);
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
      .limit(effectiveLimit + 1);

    const attached = options.conn.attach(aggFrame);
    let est: Estimate | null = null;
    let checkedEstimate = false;
    if (maxScanRows !== undefined || maxScanBytes !== undefined) {
      est = await attached.estimate();
      checkScanCircuitBreaker(est as Estimate & { bytes?: bigint | number }, maxScanRows, maxScanBytes);
      checkedEstimate = true;
    }
    const budget = buildBudget(maxScanRows, maxScanBytes, effectiveLimit + 1);
    const tbl = await attached.collect({
      budget,
      ...(checkedEstimate ? { skipEstimate: true } : {}),
    });
    const { rows: rawRows } = serializeTableRows(tbl);
    const hitProbe = rawRows.length > effectiveLimit;
    const rows = hitProbe ? rawRows.slice(0, effectiveLimit) : rawRows;
    const truncated = hitProbe || tbl.meta.complete === false;
    const complete: boolean | "unknown" = truncated ? false : tbl.meta.complete;
    return {
      table: `${database}.${table}`,
      column,
      values: rows.map((r) => ({ value: r[column] ?? null, count: r[countAlias] ?? 0 })),
      count: rows.length,
      truncated,
      complete,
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
    if (hasRequiredFiltersForTable(effectivePolicy.requiredFilters, database, table)) {
      fail("E-ROLE", `profile_table is not permitted on "${database}.${table}" while policy.requiredFilters is active; use query_semantic_model.`);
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

    const limitCap = effectivePolicy.maxLimit !== undefined ? Math.min(maxRows, effectivePolicy.maxLimit) : maxRows;
    const effectiveLimit = Math.min(validation.value.limit ?? limitCap, limitCap);
    const probeRequest = { ...validation.value, limit: effectiveLimit + 1 };
    const probePolicy: RequestPolicy =
      effectivePolicy.maxLimit !== undefined
        ? { ...effectivePolicy, maxLimit: effectiveLimit + 1 }
        : effectivePolicy;
    const frame = fromRequest(model, probeRequest, probePolicy);
    const dot = validation.value.from.indexOf(".");
    const dbPart = dot >= 0 ? validation.value.from.slice(0, dot) : undefined;
    const tblPart = dot >= 0 ? validation.value.from.slice(dot + 1) : validation.value.from;
    const planTargets: RedactTarget[] = [];
    if (typeof frame.toIR === "function") {
      try {
        for (const pt of collectPlanTables(frame.toIR())) planTargets.push(pt);
      } catch {
        // Fallback to primary table below if toIR fails on a mock frame.
      }
    }
    if (planTargets.length === 0) planTargets.push({ database: dbPart, table: tblPart });

    const res = await runFrameWithGuardrails(frame, { displayLimit: effectiveLimit, targets: planTargets });
    const out: Record<string, unknown> = {
      model: modelName,
      rows: res.rows,
      columns: res.columns,
      sql: res.compiled.sql,
      params: toJsonSafe(res.compiled.params),
      planHash: res.compiled.planHash,
      advisories: toJsonSafe(res.advisories),
      causal: res.causal,
      ledger: res.ledger,
      estimate: res.estimate ? toJsonSafe(res.estimate) : null,
      rowCount: res.rowCount,
      truncated: res.truncated,
      complete: res.complete,
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(res.redactedColumns.length > 0 ? { redactedColumns: res.redactedColumns } : {}),
    };
    const effectiveAsOf = res.asOf ?? (typeof validation.value.recordedAt === "string" ? validation.value.recordedAt : undefined);
    auditMetaMap.set(out, {
      params: toJsonSafe(res.compiled.params),
      rows: res.rows,
      ...(effectiveAsOf !== undefined ? { asOf: effectiveAsOf } : {}),
      ...(res.compiled.settings !== undefined ? { settings: res.compiled.settings } : {}),
      ...(res.ledger !== undefined && res.ledger !== null ? { ledger: res.ledger } : {}),
    });
    return out;
  };

  const handleQuerySafePlan = async (
    args: Record<string, unknown>,
    extraFilters?: readonly { readonly col: string; readonly value: string | number | boolean | null }[],
  ): Promise<Record<string, unknown>> => {
    if (!allowSafePlans) {
      fail("E-CAPABILITY", "query_safe_plan is disabled by default; set allowSafePlans: true to enable safe IR execution (L11).");
    }
    if (!("plan" in args) || args["plan"] === undefined) {
      fail("E-TYPE", "query_safe_plan requires a `plan` JSON IR object.");
    }
    const limitCap = effectivePolicy.maxLimit !== undefined ? Math.min(maxRows, effectivePolicy.maxLimit) : maxRows;
    const requestedLimit = args["limit"] !== undefined ? parsePositiveIntOption(args["limit"], "limit") : limitCap;
    const effectiveLimit = Math.min(requestedLimit, limitCap);

    const plan = loadPlan(args["plan"], {
      mode: "safe",
      allowFunctions,
      ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
      ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
    });
    assertPlanTablesAllowed(plan, effectivePolicy.allowTables);

    if (!options.conn) fail("E-OFFLINE", "query_safe_plan requires a live `conn` on the MCP server.");
    const planTables = collectPlanTables(plan);
    if (
      hasAnyRequiredFilters(effectivePolicy.requiredFilters) &&
      (Array.isArray(effectivePolicy.requiredFilters) ||
        planTables.length === 0 ||
        planTables.some((pt) => hasRequiredFiltersForTable(effectivePolicy.requiredFilters, pt.database, pt.table)))
    ) {
      fail("E-ROLE", "query_safe_plan is not permitted when policy.requiredFilters is active; use query_semantic_model or run_sealed_query.");
    }

    let boundFrame = options.conn.frame(plan as never);
    let alreadyBounded = plan.root.kind === "limit" && plan.root.n <= effectiveLimit;
    if (extraFilters && extraFilters.length > 0) {
      for (const f of extraFilters) {
        if (isRedactedForTargets(f.col, planTables)) {
          fail("E-ROLE", `Column ${JSON.stringify(f.col)} is redacted by server policy and cannot be filtered in drilldown.`);
        }
      }
      boundFrame = (boundFrame as unknown as { filter(fn: (r: Record<string, any>) => unknown): Frame<any> }).filter(
        (r) => extraFilters.map((f) => (f.value === null ? r[f.col].isNull() : r[f.col].eq(f.value))),
      );
      alreadyBounded = false;
    }
    const res = await runFrameWithGuardrails(boundFrame, {
      ...(alreadyBounded ? { displayLimit: effectiveLimit } : { applyLimit: effectiveLimit }),
      targets: planTables,
    });
    const out: Record<string, unknown> = {
      rows: res.rows,
      columns: res.columns,
      sql: res.compiled.sql,
      params: toJsonSafe(res.compiled.params),
      planHash: res.compiled.planHash,
      advisories: toJsonSafe(res.advisories),
      causal: res.causal,
      ledger: res.ledger,
      estimate: res.estimate ? toJsonSafe(res.estimate) : null,
      rowCount: res.rowCount,
      truncated: res.truncated,
      complete: res.complete,
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(res.redactedColumns.length > 0 ? { redactedColumns: res.redactedColumns } : {}),
    };
    auditMetaMap.set(out, {
      params: toJsonSafe(res.compiled.params),
      rows: res.rows,
      ...(res.asOf !== undefined ? { asOf: res.asOf } : {}),
      ...(res.compiled.settings !== undefined ? { settings: res.compiled.settings } : {}),
      ...(res.ledger !== undefined && res.ledger !== null ? { ledger: res.ledger } : {}),
    });
    return out;
  };

  const handleRunSealedQuery = async (
    args: Record<string, unknown>,
    limitOverride?: number,
  ): Promise<Record<string, unknown>> => {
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

    const limitCap = effectivePolicy.maxLimit !== undefined ? Math.min(maxRows, effectivePolicy.maxLimit) : maxRows;
    const effectiveLimit = limitOverride !== undefined ? Math.min(limitOverride, limitCap) : limitCap;

    if (serverParams) {
      for (const k of Object.keys(rawParams)) {
        if (Object.hasOwn(serverParams, k)) {
          fail("E-PARAM", `Parameter ${JSON.stringify(k)} on ${JSON.stringify(entry.alias)} is server-owned and cannot be supplied by clients.`);
        }
      }
    }

    const bindInput: Record<string, BindValue> = { ...(rawParams as Readonly<Record<string, BindValue>>) };
    const executorParams: Record<string, BindValue> = { ...(rawParams as Readonly<Record<string, BindValue>>) };
    if (serverParams) {
      const paramMeta = new Map<string, (typeof entry.parameters)[number]>(
        entry.parameters.map((p) => [String(p.name), p]),
      );
      for (const [k, v] of Object.entries(serverParams)) {
        const spec = paramMeta.get(k);
        if (!spec) continue;
        executorParams[k] = v;
        if (!spec.serverOnly) bindInput[k] = v;
      }
    }
    const serverOnlySpecs = entry.parameters.filter((p) => p.serverOnly);
    const sealedCall = bindSealedParams(entry, bindInput);
    const asOf = options.now ? options.now() : undefined;
    let auditParams: unknown = serverOnlySpecs.length > 0 && options.sealedExecutor ? executorParams : sealedCall.params;
    let auditSettings: readonly (readonly [string, string])[] | undefined = "settings" in entry ? entry.settings : undefined;

    let resultData: Table | readonly Record<string, unknown>[];
    let directColumns: readonly { readonly name: string; readonly type: string }[] | undefined;
    if (options.sealedExecutor) {
      resultData = await options.sealedExecutor(entry, Object.freeze(executorParams), sealedCall);
    } else if (verifiedManifest?.target === "direct" && "sql" in entry && options.conn) {
      const tr = connectionTransport(options.conn);
      if (!tr) {
        fail("E-OFFLINE", "No underlying transport is attached to `conn` for direct sealed manifest execution.");
      }
      let directCall = sealedCall;
      if (serverOnlySpecs.length > 0) {
        for (const sp of serverOnlySpecs) {
          if (sp.required && !(serverParams && Object.hasOwn(serverParams, sp.name))) {
            fail("E-ROLE", `Required serverOnly parameter ${JSON.stringify(sp.name)} on ${JSON.stringify(entry.alias)} is missing from serverParams.`);
          }
        }
        const relaxedEntry = {
          ...entry,
          parameters: entry.parameters.map((p) => ({ name: p.name, type: p.type, required: p.required, ...(p.many ? { many: true as const } : {}) })),
        };
        directCall = bindSealedParams(relaxedEntry as SealedEntry, executorParams);
      }
      auditParams = directCall.params;
      const present = new Set<string>(directCall.params.map((p) => p.name));
      const omitted = entry.parameters
        .filter((p) => !p.required && !present.has(p.name))
        .map((p) => ({ name: p.name, type: p.type, required: false, many: Boolean(p.many) }));
      const directSettings: readonly (readonly [string, string])[] = [
        ...entry.settings,
        ["max_result_rows", String(effectiveLimit + 1)],
        ["result_overflow_mode", "break"],
      ];
      auditSettings = directSettings;
      const compiledLike = {
        planHash: entry.planHash,
        irVersion: "0.5.0",
        compilerVersion: entry.compilerVersion,
        sql: entry.sql,
        wireSql: `${entry.sql} FORMAT RowBinaryWithNamesAndTypes`,
        codec: "row_binary" as const,
        params: directCall.params,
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
      if (serverOnlySpecs.length > 0) {
        fail("E-ROLE", `run_sealed_query cannot enforce serverOnly parameter(s) (${serverOnlySpecs.map((p) => p.name).join(", ")}) via sealedClient/sealedUrl; configure sealedExecutor or server-side authorize.`);
      }
      const client = getSealedClient();
      if (!client) {
        fail("E-OFFLINE", "run_sealed_query requires `sealedExecutor`, `sealedClient`, `sealedUrl`, or a `conn` with a `direct` manifest.");
      }
      resultData = await client.run(entry.alias, bindInput, {
        budget: { maxResultRows: effectiveLimit + 1 },
      });
    }

    const { rows: rawRows, columns } = serializeTableRows(resultData);
    const resultMetaComplete: boolean | "unknown" =
      !Array.isArray(resultData) && resultData !== null && typeof resultData === "object" && "meta" in resultData
        ? (resultData as Table).meta.complete
        : true;
    const hitLimit = rawRows.length > effectiveLimit;
    const truncated = hitLimit || resultMetaComplete === false;
    const complete: boolean | "unknown" = truncated ? false : resultMetaComplete;
    const bounded = hitLimit ? rawRows.slice(0, effectiveLimit) : rawRows;
    const { rows, redactedColumns } = redactRows(bounded, undefined, true);
    const outCols = directColumns ?? (columns.length > 0 ? columns : entry.columns.map((c) => ({ name: c.name, type: c.type })));
    const out: Record<string, unknown> = {
      query: entry.alias,
      hash: entry.hash,
      rows,
      columns: outCols,
      rowCount: rows.length,
      truncated,
      complete,
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(redactedColumns.length > 0 ? { redactedColumns } : {}),
    };
    const sealedLedger = entry.governance?.ledger !== undefined ? toJsonSafe(entry.governance.ledger) : undefined;
    auditMetaMap.set(out, {
      params: toJsonSafe(auditParams),
      rows,
      ...(asOf !== undefined ? { asOf } : {}),
      ...(auditSettings !== undefined ? { settings: auditSettings } : {}),
      ...(sealedLedger !== undefined ? { ledger: sealedLedger } : {}),
    });
    return out;
  };

  const formatVqrSummary = (entry: VerifiedQueryEntry, ev: EvaluatedVerifiedQuery, score?: number): Record<string, unknown> => ({
    id: entry.id,
    question: entry.question,
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.description ? { description: entry.description } : {}),
    tags: ev.tags,
    planHash: ev.planHash,
    pinnedPlanHash: ev.pinnedPlanHash,
    planHashMatch: ev.planHashMatch,
    causal: ev.causal,
    ok: ev.ok,
    ...(entry.request ? { request: toJsonSafe(entry.request) } : {}),
    ...(entry.ir ? { ir: toJsonSafe(entry.ir) } : {}),
    ...(score !== undefined ? { score } : {}),
  });

  const handleListVerifiedQueries = (args: Record<string, unknown>): Record<string, unknown> => {
    const tagFilter = args["tag"] !== undefined
      ? (typeof args["tag"] === "string" ? args["tag"] : fail("E-TYPE", "tag must be a string."))
      : undefined;
    const modelFilter = args["model"] !== undefined
      ? (typeof args["model"] === "string" ? args["model"] : fail("E-TYPE", "model must be a string."))
      : undefined;
    const queries = vqrRecords
      .filter(({ entry, eval: ev }) => {
        if (!isVqrEntryAllowed(entry)) return false;
        if (tagFilter && !ev.tags.includes(tagFilter)) return false;
        if (modelFilter && entry.model !== modelFilter) return false;
        return true;
      })
      .map(({ entry, eval: ev }) => formatVqrSummary(entry, ev));
    return { queries, count: queries.length };
  };

  const handleMatchVerifiedQuery = (args: Record<string, unknown>): Record<string, unknown> => {
    const question = args["question"];
    if (typeof question !== "string" || !question.trim()) {
      fail("E-TYPE", "match_verified_query requires a non-empty string `question`.");
    }
    const tagFilter = args["tag"] !== undefined
      ? (typeof args["tag"] === "string" ? args["tag"] : fail("E-TYPE", "tag must be a string."))
      : undefined;
    const modelFilter = args["model"] !== undefined
      ? (typeof args["model"] === "string" ? args["model"] : fail("E-TYPE", "model must be a string."))
      : undefined;
    const limit = args["limit"] !== undefined
      ? Math.min(parsePositiveIntOption(args["limit"], "limit"), 20)
      : 5;
    const qTokens = tokenizeVqrText(question);
    const ranked = vqrRecords
      .filter(({ entry, eval: ev }) => {
        if (!isVqrEntryAllowed(entry)) return false;
        if (tagFilter && !ev.tags.includes(tagFilter)) return false;
        if (modelFilter && entry.model !== modelFilter) return false;
        return true;
      })
      .map(({ entry, eval: ev }) => ({
        entry,
        ev,
        score: scoreVqrEntry(entry, question, qTokens),
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0))
      .slice(0, limit)
      .map(({ entry, ev, score }) => formatVqrSummary(entry, ev, score));
    return {
      question,
      matches: ranked,
      count: ranked.length,
      bestMatch: ranked[0] ?? null,
    };
  };

  const handleAppDrilldown = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (!enableMcpApps) {
      fail("E-CAPABILITY", "chdf_app_drilldown is disabled when enableMcpApps is false.");
    }
    const rawLimit = args["limit"] !== undefined ? parsePositiveIntOption(args["limit"], "limit") : maxRows;
    const effectiveLimit = Math.min(rawLimit, maxRows);

    const addedFilters: { readonly col: string; readonly value: string | number | boolean | null }[] = [];
    if (args["dimension"] !== undefined) {
      const dim = args["dimension"];
      if (typeof dim !== "string" || !dim.trim() || FORBIDDEN_KEYS.has(dim) || !SAFE_DRILLDOWN_COL_RE.test(dim)) {
        fail("E-TYPE", `drilldown dimension must be a safe identifier string, got ${JSON.stringify(dim)}.`);
      }
      if (!Object.hasOwn(args, "value") || !isDrilldownScalar(args["value"])) {
        fail("E-TYPE", "drilldown value must be a scalar (string, finite number, boolean, or null).");
      }
      addedFilters.push({ col: dim, value: args["value"] });
    }
    if (args["filter"] !== undefined) {
      if (!isPlain(args["filter"])) fail("E-TYPE", "drilldown `filter` must be a plain object.");
      assertNoForbiddenKeys(args["filter"], "drilldown filter");
      for (const [k, v] of Object.entries(args["filter"])) {
        if (FORBIDDEN_KEYS.has(k) || !SAFE_DRILLDOWN_COL_RE.test(k)) {
          fail("E-TYPE", `Invalid drilldown filter column ${JSON.stringify(k)}.`);
        }
        if (!isDrilldownScalar(v)) {
          fail("E-TYPE", `Drilldown filter value for ${JSON.stringify(k)} must be a scalar (string, finite number, boolean, or null).`);
        }
        addedFilters.push({ col: k, value: v });
      }
    }

    const explicitSource = args["source"];
    let source: "semantic" | "sealed" | "safe_plan";
    if (explicitSource !== undefined) {
      if (explicitSource !== "semantic" && explicitSource !== "sealed" && explicitSource !== "safe_plan") {
        fail("E-TYPE", `Unsupported drilldown source ${JSON.stringify(explicitSource)}; expected "semantic", "sealed", or "safe_plan".`);
      }
      source = explicitSource;
    } else if (args["request"] !== undefined) {
      source = "semantic";
    } else if (args["query"] !== undefined) {
      source = "sealed";
    } else if (args["plan"] !== undefined) {
      source = "safe_plan";
    } else {
      fail("E-TYPE", "chdf_app_drilldown requires `request` (semantic), `query` (sealed), or `plan` (safe_plan).");
    }

    const appliedMeta = addedFilters.map((f) => ({ col: f.col, op: f.value === null ? "isNull" : "eq", ...(f.value === null ? {} : { value: f.value }) }));

    if (source === "semantic") {
      if (!isPlain(args["request"])) fail("E-TYPE", "semantic drilldown requires a plain object `request`.");
      assertNoForbiddenKeys(args["request"], "request");
      const rawReq = args["request"];
      const fromStr = typeof rawReq["from"] === "string" ? rawReq["from"] : "";
      const dot = fromStr.indexOf(".");
      const dbPart = dot >= 0 ? fromStr.slice(0, dot) : undefined;
      const tblPart = dot >= 0 ? fromStr.slice(dot + 1) : fromStr || undefined;
      const semTargets: RedactTarget[] = [{ database: dbPart, table: tblPart }];
      try {
        const { model } = resolveModel(args["model"]);
        for (const td of model.describe().tables) semTargets.push({ database: td.database, table: td.table });
      } catch {
        // Model resolution errors will be surfaced by handleQuerySemanticModel.
      }
      for (const f of addedFilters) {
        if (isRedactedForTargets(f.col, semTargets)) {
          fail("E-ROLE", `Column ${JSON.stringify(f.col)} is redacted by server policy and cannot be filtered in drilldown.`);
        }
      }
      const nextWhere =
        addedFilters.length === 0
          ? rawReq["where"]
          : rawReq["where"] === undefined
            ? appliedMeta
            : Array.isArray(rawReq["where"])
              ? [...rawReq["where"], ...appliedMeta]
              : isPlain(rawReq["where"])
                ? [rawReq["where"], ...appliedMeta]
                : rawReq["where"];
      const reqLimit =
        typeof rawReq["limit"] === "number" && Number.isSafeInteger(rawReq["limit"]) && rawReq["limit"] >= 1
          ? Math.min(rawReq["limit"], effectiveLimit)
          : effectiveLimit;
      const drilledReq: Record<string, unknown> = {
        ...rawReq,
        ...(nextWhere !== undefined ? { where: nextWhere } : {}),
        limit: reqLimit,
      };
      const out = await handleQuerySemanticModel({
        request: drilledReq,
        ...(args["model"] !== undefined ? { model: args["model"] } : {}),
      });
      const drilled: Record<string, unknown> = {
        ...out,
        complete: out["complete"] !== undefined ? out["complete"] : out["truncated"] !== true,
        drilldown: { source, appliedFilters: appliedMeta },
      };
      const outMeta = auditMetaMap.get(out);
      if (outMeta) auditMetaMap.set(drilled, outMeta);
      return drilled;
    }

    if (source === "sealed") {
      if (args["params"] !== undefined && !isPlain(args["params"])) {
        fail("E-TYPE", "sealed drilldown `params` must be a plain object.");
      }
      const baseParams = (args["params"] as Record<string, unknown> | undefined) ?? {};
      assertNoForbiddenKeys(baseParams, "params");
      const mergedParams: Record<string, unknown> = { ...baseParams };
      for (const f of addedFilters) {
        if (isRedactedForTargets(f.col, undefined, true)) {
          fail("E-ROLE", `Column ${JSON.stringify(f.col)} is redacted by server policy and cannot be filtered in drilldown.`);
        }
        mergedParams[f.col] = f.value;
      }
      const out = await handleRunSealedQuery(
        {
          query: args["query"],
          params: mergedParams,
        },
        effectiveLimit,
      );
      const drilled: Record<string, unknown> = {
        ...out,
        complete: out["complete"] !== undefined ? out["complete"] : out["truncated"] !== true,
        drilldown: { source, appliedFilters: appliedMeta },
      };
      const outMeta = auditMetaMap.get(out);
      if (outMeta) auditMetaMap.set(drilled, outMeta);
      return drilled;
    }

    if (hasAnyRequiredFilters(effectivePolicy.requiredFilters)) {
      fail("E-ROLE", "safe_plan drilldown is not permitted when policy.requiredFilters is active; use semantic or sealed source.");
    }
    const out = await handleQuerySafePlan(
      { plan: args["plan"], limit: effectiveLimit },
      addedFilters,
    );
    const drilled: Record<string, unknown> = {
      ...out,
      complete: out["complete"] !== undefined ? out["complete"] : out["truncated"] !== true,
      drilldown: { source, appliedFilters: appliedMeta },
    };
    const outMeta = auditMetaMap.get(out);
    if (outMeta) auditMetaMap.set(drilled, outMeta);
    return drilled;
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
    if (enableMcpApps) {
      out.push({
        uri: MCP_APP_EXPLORER_URI,
        name: "chdf Proof-Carrying BI Explorer",
        description: "Zero-network, CSP-strict Tufte-slate interactive BI panel for proof-carrying chdf query results (SEP-1865).",
        mimeType: MCP_APP_MIME_TYPE,
        _meta: {
          ui: {
            csp: MCP_APP_CSP_META,
          },
        },
      });
    }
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
    if (hasVerifiedQueries) {
      out.push({
        uri: "chdf://vqr/queries",
        name: "Verified Query Repository",
        description: "Pre-verified golden queries with pinned planHash and causal status.",
        mimeType: "application/json",
      });
    }
    if (receiptLedger) {
      out.push({
        uri: MCP_RECEIPTS_RESOURCE_URI,
        name: "Analytical Receipts Chain",
        description: "Hash-chained ALLOW/REFUSE audit receipts and verification status for guarded query executions.",
        mimeType: "application/json",
      });
    }
    return Object.freeze(out);
  };

  const readResource = (uri: string): McpResourceContent => {
    if (typeof uri !== "string" || !uri) fail("E-TYPE", "resources/read requires a non-empty string uri.");
    if (uri === MCP_APP_EXPLORER_URI) {
      if (!enableMcpApps) fail("E-NAME", `Resource ${JSON.stringify(uri)} is disabled (enableMcpApps: false).`);
      return {
        uri,
        mimeType: MCP_APP_MIME_TYPE,
        text: buildMcpAppExplorerHtml({
          title: serverName,
          maxTableRows: maxRows,
        }),
        _meta: {
          ui: {
            csp: MCP_APP_CSP_META,
          },
        },
      };
    }
    if (uri === "chdf://guide/summary") {
      return { uri, mimeType: "text/plain", text: guide(options.extraDocs ? { extra: options.extraDocs } : undefined) };
    }
    if (uri === "chdf://catalog/schema") {
      if (!activeCatalogOrConn()) fail("E-NAME", `Resource ${JSON.stringify(uri)} is not available (no catalog or connection configured).`);
      const payload = handleListTables({});
      return { uri, mimeType: "application/json", text: JSON.stringify(toJsonSafe(payload), null, 2) };
    }
    if (uri.startsWith("chdf://models/")) {
      let mName: string;
      try {
        mName = decodeURIComponent(uri.slice("chdf://models/".length));
      } catch {
        fail("E-NAME", `Malformed semantic model resource URI ${JSON.stringify(uri)}.`);
      }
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
    if (uri === "chdf://vqr/queries") {
      if (!hasVerifiedQueries) fail("E-NAME", `Resource ${JSON.stringify(uri)} is not available (no verifiedQueries configured).`);
      const payload = handleListVerifiedQueries({});
      return { uri, mimeType: "application/json", text: JSON.stringify(toJsonSafe(payload), null, 2) };
    }
    if (uri === MCP_RECEIPTS_RESOURCE_URI) {
      if (!receiptLedger) fail("E-NAME", `Resource ${JSON.stringify(uri)} is not available (receipts option is not enabled).`);
      const exported = receiptLedger.export();
      if (tenantId !== undefined && exported.receipts.some((r) => r.tenantId !== tenantId)) {
        fail("E-ROLE", `Refusing cross-tenant receipt chain read on ${MCP_RECEIPTS_RESOURCE_URI}: ledger contains entries outside tenant ${JSON.stringify(tenantId)}.`);
      }
      const hasEd25519 = exported.receipts.some((r) => r.algorithm === "ed25519");
      const verification = hasEd25519
        ? { ok: null, asyncVerificationRequired: true, count: exported.count, headHash: exported.headHash }
        : receiptLedger.verify();
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(toJsonSafe({ ...exported, verification }), null, 2),
      };
    }
    fail("E-NAME", `Unknown MCP resource ${JSON.stringify(uri)}.`);
  };

  // ---- Prompts ---------------------------------------------------------------------------------

  const listPrompts = (): readonly McpPromptDefinition[] => Object.freeze([...promptDefs]);

  const getPrompt = async (name: string, rawArgs: unknown = {}): Promise<McpPromptResult> => {
    if (typeof name !== "string" || !name) fail("E-TYPE", "prompts/get requires a non-empty string `name`.");
    const entry = promptsMap.get(name);
    if (!entry) {
      fail("E-NAME", `Unknown MCP prompt ${JSON.stringify(name)}.`, {
        suggestion: `Available prompts: ${[...promptsMap.keys()].join(", ")}.`,
      });
    }
    const argsObj = rawArgs === undefined ? {} : rawArgs;
    if (!isPlain(argsObj)) fail("E-TYPE", "prompts/get `arguments` must be a plain object.");
    assertNoForbiddenKeys(argsObj, "prompt arguments");
    const stringArgs: Record<string, string> = {};
    for (const [k, v] of Object.entries(argsObj)) {
      if (v === undefined || v === null) continue;
      if (typeof v !== "string") fail("E-TYPE", `Prompt argument ${JSON.stringify(k)} must be a string.`);
      stringArgs[k] = v;
    }
    for (const argSpec of entry.arguments ?? []) {
      if (argSpec.required && !(argSpec.name in stringArgs)) {
        fail("E-PARAM", `Prompt ${JSON.stringify(name)} requires argument ${JSON.stringify(argSpec.name)}.`);
      }
    }
    return await entry.render(Object.freeze(stringArgs));
  };

  // ---- Tool Dispatch ---------------------------------------------------------------------------

  const finishAuditedTool = async (
    name: string,
    args: unknown,
    payload: Record<string, unknown>,
  ): Promise<McpToolResult> => {
    let receipt: AnalyticalReceipt | undefined;
    try {
      receipt = await recordToolReceipt(name, "ALLOW", args, payload);
    } catch (auditErr) {
      return makeToolError(formatErrorPayload(auditErr));
    }
    if (receipt) {
      return makeToolSuccess({ ...payload, receipt: compactReceiptSummary(receipt) });
    }
    return makeToolSuccess(payload);
  };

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
          return await finishAuditedTool(name, args, await handleQuerySemanticModel(args));
        case "query_safe_plan":
          return await finishAuditedTool(name, args, await handleQuerySafePlan(args));
        case "run_sealed_query":
          return await finishAuditedTool(name, args, await handleRunSealedQuery(args));
        case "list_verified_queries":
          if (!hasVerifiedQueries) fail("E-CAPABILITY", "No verifiedQueries are configured on this MCP server.");
          return makeToolSuccess(handleListVerifiedQueries(args));
        case "match_verified_query":
          if (!hasVerifiedQueries) fail("E-CAPABILITY", "No verifiedQueries are configured on this MCP server.");
          return makeToolSuccess(handleMatchVerifiedQuery(args));
        case "chdf_app_drilldown":
          return await finishAuditedTool(name, args, await handleAppDrilldown(args));
        default:
          return makeToolError({
            code: "E-NAME",
            message: `Unknown MCP tool ${JSON.stringify(name)}.`,
            availableTools: toolDefs.map((d) => d.name),
          });
      }
    } catch (err) {
      const errorPayload =
        err && typeof err === "object" && "_mcpPayload" in err
          ? (err as { _mcpPayload: Record<string, unknown> })._mcpPayload
          : formatErrorPayload(err);
      if (typeof name === "string" && AUDITED_RECEIPT_TOOLS.has(name)) {
        try {
          const receipt = await recordToolReceipt(name, "REFUSE", rawArgs, errorPayload);
          if (receipt) {
            return makeToolError({ ...errorPayload, receipt: compactReceiptSummary(receipt) });
          }
        } catch {
          // Never mask tool errors or reject out of callTool if receipt persistence fails.
        }
      }
      return makeToolError(errorPayload);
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
        const capabilities: Record<string, unknown> = { tools: {}, resources: {}, prompts: {} };
        if (enableMcpApps && protocolVersion !== "2024-11-05") {
          capabilities["extensions"] = {
            [MCP_APP_EXTENSION_ID]: {
              mimeTypes: [MCP_APP_MIME_TYPE],
            },
          };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities,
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
      case "prompts/list":
        return { jsonrpc: "2.0", id, result: { prompts: listPrompts() } };
      case "prompts/get": {
        if (!isPlain(params) || typeof params["name"] !== "string" || !params["name"]) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: prompts/get requires { name: string, arguments?: object }." },
          };
        }
        try {
          const promptRes = await getPrompt(params["name"], params["arguments"]);
          return { jsonrpc: "2.0", id, result: promptRes };
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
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
    listPrompts,
    getPrompt,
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
      chain = chain.then(() => processLine(line)).catch(() => {
        // Isolate per-line I/O or handler errors so subsequent stdio messages are still processed.
      });
      nl = buffer.indexOf("\n");
    }
  };

  const flushTail = async (): Promise<void> => {
    const tail = buffer + decoder.decode();
    buffer = "";
    if (tail.trim()) {
      chain = chain.then(() => processLine(tail)).catch(() => {
        // Keep flushTail resilient to individual line errors.
      });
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

function assertSafeUrlString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || /[\r\n\0"\s]/.test(value)) {
    fail("E-TYPE", `${label} must be a non-empty URL string without whitespace, quotes, or control characters.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    fail("E-TYPE", `${label} must be a valid absolute URL, got ${JSON.stringify(value)}.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    fail("E-TYPE", `${label} must use http:// or https://, got ${JSON.stringify(value)}.`);
  }
  return value;
}

function validateOAuthOptions(raw: McpOAuthOptions | undefined): McpOAuthOptions | undefined {
  if (raw === undefined) return undefined;
  if (!isPlain(raw)) fail("E-TYPE", "createMcpHandler({ oauth }) must be a plain object.");
  if (!Array.isArray(raw.authorizationServers) || raw.authorizationServers.length === 0) {
    fail("E-TYPE", "oauth.authorizationServers must be a non-empty array of issuer URLs.");
  }
  const authorizationServers = raw.authorizationServers.map((u, i) =>
    assertSafeUrlString(u, `oauth.authorizationServers[${i}]`),
  );
  const resource = raw.resource !== undefined ? assertSafeUrlString(raw.resource, "oauth.resource") : undefined;
  const resourceDocumentation =
    raw.resourceDocumentation !== undefined
      ? assertSafeUrlString(raw.resourceDocumentation, "oauth.resourceDocumentation")
      : undefined;
  const resourceMetadataUrl =
    raw.resourceMetadataUrl !== undefined
      ? assertSafeUrlString(raw.resourceMetadataUrl, "oauth.resourceMetadataUrl")
      : undefined;
  let scopesSupported: readonly string[] | undefined;
  if (raw.scopesSupported !== undefined) {
    if (!Array.isArray(raw.scopesSupported)) fail("E-TYPE", "oauth.scopesSupported must be an array of scope strings.");
    scopesSupported = raw.scopesSupported.map((s) => {
      if (typeof s !== "string" || !s.trim() || /[\r\n\0"\s]/.test(s)) {
        fail("E-TYPE", `Invalid OAuth scope ${JSON.stringify(s)}.`);
      }
      return s;
    });
  }
  let bearerMethodsSupported: readonly ("header" | "body" | "query")[] | undefined;
  if (raw.bearerMethodsSupported !== undefined) {
    if (!Array.isArray(raw.bearerMethodsSupported) || raw.bearerMethodsSupported.length === 0) {
      fail("E-TYPE", "oauth.bearerMethodsSupported must be a non-empty array.");
    }
    for (const m of raw.bearerMethodsSupported) {
      if (m !== "header" && m !== "body" && m !== "query") {
        fail("E-TYPE", `Invalid bearer method ${JSON.stringify(m)} in oauth.bearerMethodsSupported.`);
      }
    }
    bearerMethodsSupported = [...raw.bearerMethodsSupported];
  }
  return Object.freeze({
    authorizationServers: Object.freeze(authorizationServers),
    ...(resource !== undefined ? { resource } : {}),
    ...(scopesSupported !== undefined ? { scopesSupported: Object.freeze(scopesSupported) } : {}),
    ...(bearerMethodsSupported !== undefined ? { bearerMethodsSupported: Object.freeze(bearerMethodsSupported) } : {}),
    ...(resourceDocumentation !== undefined ? { resourceDocumentation } : {}),
    ...(resourceMetadataUrl !== undefined ? { resourceMetadataUrl } : {}),
  });
}

function buildOAuthMetadataResponse(
  oauth: McpOAuthOptions,
  request: Request,
  matchPath: string | undefined,
): Record<string, unknown> {
  const origin = new URL(request.url).origin;
  const defaultResource = `${origin}${matchPath ?? ""}` || origin;
  return {
    resource: oauth.resource ?? defaultResource,
    authorization_servers: [...oauth.authorizationServers],
    bearer_methods_supported: [...(oauth.bearerMethodsSupported ?? ["header"])],
    ...(oauth.scopesSupported ? { scopes_supported: [...oauth.scopesSupported] } : {}),
    ...(oauth.resourceDocumentation ? { resource_documentation: oauth.resourceDocumentation } : {}),
  };
}

function formatOAuthWwwAuthenticate(
  oauth: McpOAuthOptions,
  request: Request,
  matchPath: string | undefined,
): string {
  const origin = new URL(request.url).origin;
  const metadataUrl =
    oauth.resourceMetadataUrl ??
    `${origin}${OAUTH_WELL_KNOWN_PREFIX}${matchPath && matchPath !== "/" ? matchPath : ""}`;
  const parts = [`Bearer resource_metadata="${metadataUrl}"`];
  if (oauth.scopesSupported && oauth.scopesSupported.length > 0) {
    parts.push(`scope="${oauth.scopesSupported.join(" ")}"`);
  }
  return parts.join(", ");
}

/** Create a WinterCG Web-Fetch Streamable HTTP MCP handler (`(req: Request) => Promise<Response>`, decisions 0237, 0244, 0262). */
export function createMcpHandler(options: McpHandlerOptions = {}): (request: Request) => Promise<Response> {
  const autoManageLedgers = Boolean(options.receipts && !options.receipts.ledger && options.authorize !== undefined);
  const makeManagedLedger = (): ReceiptLedger =>
    createReceiptLedger({
      ...(options.receipts?.genesisHash !== undefined ? { genesisHash: options.receipts.genesisHash } : {}),
      ...(options.receipts?.algorithm !== undefined ? { algorithm: options.receipts.algorithm } : {}),
      ...(options.receipts?.key !== undefined ? { key: options.receipts.key } : {}),
      ...(options.receipts?.privateKey !== undefined ? { privateKey: options.receipts.privateKey } : {}),
      ...(options.receipts?.publicKey !== undefined ? { publicKey: options.receipts.publicKey } : {}),
      ...(options.receipts?.keyId !== undefined ? { keyId: options.receipts.keyId } : {}),
      ...(options.receipts?.maxEntries !== undefined ? { maxEntries: options.receipts.maxEntries } : {}),
    });
  const tenantLedgers = autoManageLedgers ? new Map<string, ReceiptLedger>() : undefined;
  const getTenantLedger = (tid: string | undefined): ReceiptLedger | undefined => {
    if (!autoManageLedgers) return options.receipts?.ledger;
    if (tid === undefined) return makeManagedLedger();
    let ledger = tenantLedgers!.get(tid);
    if (!ledger) {
      ledger = makeManagedLedger();
      tenantLedgers!.set(tid, ledger);
    }
    return ledger;
  };
  const effectiveOptions: McpHandlerOptions = autoManageLedgers
    ? {
        ...options,
        receipts: {
          ...options.receipts!,
          ledger: makeManagedLedger(),
        },
      }
    : options;
  const server = createMcpServer(effectiveOptions);
  const cors = resolveCors(options.cors);
  const oauth = validateOAuthOptions(options.oauth);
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
  const oauthPaths = oauth
    ? new Set(
        matchPath && matchPath !== "/"
          ? [OAUTH_WELL_KNOWN_PREFIX, `${OAUTH_WELL_KNOWN_PREFIX}${matchPath}`]
          : [OAUTH_WELL_KNOWN_PREFIX],
      )
    : undefined;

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
    let pathname: string;
    try {
      pathname = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    } catch {
      return jsonRes(request, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request URL." } });
    }

    // RFC 9728 OAuth 2.1 Protected Resource Metadata discovery endpoint.
    if (oauth && oauthPaths?.has(pathname)) {
      if (method === "OPTIONS" && cors) {
        const h = new Headers();
        applyCors(request, h, true);
        return new Response(null, { status: 204, headers: h });
      }
      if (method === "GET") {
        return jsonRes(request, 200, buildOAuthMetadataResponse(oauth, request, matchPath));
      }
      return jsonRes(
        request,
        405,
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: `Method ${method} not allowed; use GET.` } },
        { allow: cors ? "GET, OPTIONS" : "GET" },
      );
    }

    if (matchPath !== undefined && pathname !== matchPath) {
      return jsonRes(request, 404, { jsonrpc: "2.0", id: null, error: { code: -32601, message: `Not found: ${pathname}.` } });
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

    // Strict per-request tenant isolation: keep shared `server` fast path when authorize returns no overrides.
    let activeServer: McpServer = server;
    if (authorize) {
      try {
        const authOut = await authorize(request);
        if (authOut instanceof Response) {
          const h = new Headers(authOut.headers);
          if (authOut.status === 401 && oauth && !h.has("www-authenticate")) {
            h.set("www-authenticate", formatOAuthWwwAuthenticate(oauth, request, matchPath));
          }
          applyCors(request, h, false);
          return new Response(authOut.body, { status: authOut.status, statusText: authOut.statusText, headers: h });
        }
        if (authOut !== undefined && authOut !== null) {
          if (!isPlain(authOut)) {
            throw new Error("authorize() must return void, a Response, or a plain McpAuthContext object.");
          }
          if (hasAuthContextOverrides(authOut)) {
            const mergedOpts = mergeAuthServerOptions(effectiveOptions, authOut);
            const scopedOpts: McpServerOptions =
              autoManageLedgers && options.receipts
                ? {
                    ...mergedOpts,
                    receipts: {
                      ...options.receipts,
                      ledger: getTenantLedger(mergedOpts.tenantId)!,
                    },
                  }
                : mergedOpts;
            activeServer = createMcpServer(scopedOpts);
          }
        }
      } catch (err) {
        const rawStatus =
          err !== null && typeof err === "object"
            ? ((err as { httpStatus?: unknown }).httpStatus ?? (err as { status?: unknown }).status)
            : undefined;
        const status = rawStatus === 401 || rawStatus === 403 ? rawStatus : 500;
        const message = status === 401 ? "Unauthorized." : status === 403 ? "Forbidden." : "Authorization failed.";
        const extraHeaders: Record<string, string> | undefined =
          status === 401 && oauth
            ? { "www-authenticate": formatOAuthWwwAuthenticate(oauth, request, matchPath) }
            : undefined;
        return jsonRes(request, status, { jsonrpc: "2.0", id: null, error: { code: -32001, message } }, extraHeaders);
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
        const res = await activeServer.handleMessage(item);
        if (res !== null) responses.push(res);
      }
      if (responses.length === 0) {
        const h = new Headers();
        applyCors(request, h, false);
        return new Response(null, { status: 202, headers: h });
      }
      return jsonRes(request, 200, responses);
    }

    const res = await activeServer.handleMessage(parsed);
    if (res === null) {
      const h = new Headers();
      applyCors(request, h, false);
      return new Response(null, { status: 202, headers: h });
    }
    return jsonRes(request, 200, res);
  };
}

// ---- LLM Function-Calling & AI SDK v5/v6 Adapters ----------------------------------------------

function resolveTargetServerOptions(
  target: SemanticModel<any, any> | SealManifestInput | readonly EndpointSpecInput[] | McpServerOptions,
  options: Omit<LlmToolsOptions, "provider"> & Partial<AiToolsOptions>,
  callerName: string,
): { readonly serverOpts: McpServerOptions; readonly filter: readonly string[] | undefined } {
  let serverOpts: McpServerOptions;
  let filter: readonly string[] | undefined = options.tools;

  if (isSemanticModelLike(target)) {
    serverOpts = {
      model: target,
      ...(options.conn !== undefined ? { conn: options.conn } : {}),
      ...(options.catalog !== undefined ? { catalog: options.catalog } : {}),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      ...(options.table !== undefined ? { table: options.table } : {}),
      ...(options.allowSafePlans !== undefined ? { allowSafePlans: options.allowSafePlans } : {}),
      ...(options.allowFunctions !== undefined ? { allowFunctions: options.allowFunctions } : {}),
      ...(options.requireCausal !== undefined ? { requireCausal: options.requireCausal } : {}),
      ...(options.maxScanRows !== undefined ? { maxScanRows: options.maxScanRows } : {}),
      ...(options.maxScanBytes !== undefined ? { maxScanBytes: options.maxScanBytes } : {}),
      ...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
      ...(options.redactColumns !== undefined ? { redactColumns: options.redactColumns } : {}),
      ...(options.verifiedQueries !== undefined ? { verifiedQueries: options.verifiedQueries } : {}),
      ...(options.serverParams !== undefined ? { serverParams: options.serverParams } : {}),
      ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
    };
    filter ??= ["query_semantic_model"];
  } else if (isManifestLike(target)) {
    serverOpts = {
      manifest: target,
      ...(options.conn !== undefined ? { conn: options.conn } : {}),
      ...(options.catalog !== undefined ? { catalog: options.catalog } : {}),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      ...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
      ...(options.redactColumns !== undefined ? { redactColumns: options.redactColumns } : {}),
      ...(options.serverParams !== undefined ? { serverParams: options.serverParams } : {}),
      ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
    };
    filter ??= ["run_sealed_query"];
  } else if (isPlain(target)) {
    serverOpts = {
      ...(target as McpServerOptions),
      ...(options.conn !== undefined ? { conn: options.conn } : {}),
      ...(options.catalog !== undefined ? { catalog: options.catalog } : {}),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      ...(options.table !== undefined ? { table: options.table } : {}),
      ...(options.allowSafePlans !== undefined ? { allowSafePlans: options.allowSafePlans } : {}),
      ...(options.allowFunctions !== undefined ? { allowFunctions: options.allowFunctions } : {}),
      ...(options.requireCausal !== undefined ? { requireCausal: options.requireCausal } : {}),
      ...(options.maxScanRows !== undefined ? { maxScanRows: options.maxScanRows } : {}),
      ...(options.maxScanBytes !== undefined ? { maxScanBytes: options.maxScanBytes } : {}),
      ...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
      ...(options.redactColumns !== undefined ? { redactColumns: options.redactColumns } : {}),
      ...(options.verifiedQueries !== undefined ? { verifiedQueries: options.verifiedQueries } : {}),
      ...(options.serverParams !== undefined ? { serverParams: options.serverParams } : {}),
      ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
    };
  } else {
    fail("E-TYPE", `${callerName}() expects a SemanticModel, SealManifest, or McpServerOptions object.`);
  }
  return { serverOpts, filter };
}

function cloneJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!FORBIDDEN_KEYS.has(k)) out[k] = cloneJsonValue(v);
  }
  return out;
}

function checkJsonSchemaPropValue(val: unknown, schema: Record<string, unknown>, key: string): StandardSchemaIssue[] {
  const issues: StandardSchemaIssue[] = [];
  if (Array.isArray(schema["enum"]) && !schema["enum"].includes(val)) {
    issues.push({ message: `Expected one of ${JSON.stringify(schema["enum"])}.`, path: [key] });
    return issues;
  }
  const typ = schema["type"];
  if (typ === "string" && typeof val !== "string") {
    issues.push({ message: `Expected string.`, path: [key] });
  } else if (typ === "integer") {
    if (typeof val !== "number" || !Number.isInteger(val)) {
      issues.push({ message: `Expected integer.`, path: [key] });
    } else {
      if (typeof schema["minimum"] === "number" && val < schema["minimum"]) {
        issues.push({ message: `Must be >= ${schema["minimum"]}.`, path: [key] });
      }
      if (typeof schema["maximum"] === "number" && val > schema["maximum"]) {
        issues.push({ message: `Must be <= ${schema["maximum"]}.`, path: [key] });
      }
    }
  } else if (typ === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
    issues.push({ message: `Expected finite number.`, path: [key] });
  } else if (typ === "boolean" && typeof val !== "boolean") {
    issues.push({ message: `Expected boolean.`, path: [key] });
  } else if (typ === "array" && !Array.isArray(val)) {
    issues.push({ message: `Expected array.`, path: [key] });
  } else if (typ === "object" && !isPlain(val)) {
    issues.push({ message: `Expected plain object.`, path: [key] });
  }
  return issues;
}

function makeStandardJsonSchema(inputSchema: Record<string, unknown>): StandardJsonSchemaV1<Record<string, unknown>> {
  const outputSchema: Record<string, unknown> = { type: "object", additionalProperties: true };
  return Object.freeze({
    "~standard": Object.freeze({
      version: 1 as const,
      vendor: "chdf" as const,
      validate(value: unknown): StandardSchemaResult<Record<string, unknown>> {
        if (!isPlain(value)) {
          return { issues: [{ message: "Expected a plain object." }] };
        }
        try {
          assertNoForbiddenKeys(value, "tool input");
        } catch (err) {
          return { issues: [{ message: err instanceof Error ? err.message : String(err) }] };
        }
        const issues: StandardSchemaIssue[] = [];
        const required = Array.isArray(inputSchema["required"]) ? (inputSchema["required"] as string[]) : [];
        for (const reqKey of required) {
          if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
            issues.push({ message: `Missing required property "${reqKey}".`, path: [reqKey] });
          }
        }
        const props = isPlain(inputSchema["properties"])
          ? (inputSchema["properties"] as Record<string, unknown>)
          : undefined;
        if (inputSchema["additionalProperties"] === false && props) {
          for (const k of Object.keys(value)) {
            if (!Object.hasOwn(props, k)) {
              issues.push({ message: `Unexpected property "${k}".`, path: [k] });
            }
          }
        }
        if (props) {
          for (const [k, propSchema] of Object.entries(props)) {
            if (Object.hasOwn(value, k) && value[k] !== undefined && isPlain(propSchema)) {
              issues.push(...checkJsonSchemaPropValue(value[k], propSchema, k));
            }
          }
        }
        if (issues.length > 0) return { issues };
        return { value };
      },
      jsonSchema: Object.freeze({
        input: () => cloneJsonValue(inputSchema) as Record<string, unknown>,
        output: () => cloneJsonValue(outputSchema) as Record<string, unknown>,
      }),
    }),
  });
}

function summarizeForModelOutput(output: Record<string, unknown>, previewRows: number): AiToolModelOutput {
  if (Array.isArray(output["rows"])) {
    const rawRows = output["rows"] as unknown[];
    const compact: Record<string, unknown> = {};
    for (const k of ["model", "query", "hash", "tenantId", "columns", "rowCount", "truncated", "planHash", "advisories", "estimate", "redactedColumns", "sql"] as const) {
      if (output[k] !== undefined) compact[k] = output[k];
    }
    compact["rowCount"] = typeof output["rowCount"] === "number" ? output["rowCount"] : rawRows.length;
    compact["previewRows"] = rawRows.slice(0, previewRows);
    compact["previewTruncated"] = rawRows.length > previewRows;
    if (isPlain(output["causal"])) {
      const c = output["causal"];
      compact["causal"] = {
        ok: c["ok"] === true,
        violationCount: Array.isArray(c["violations"]) ? c["violations"].length : 0,
        opaqueCount: Array.isArray(c["opaque"]) ? c["opaque"].length : 0,
      };
    }
    if (isPlain(output["ledger"])) {
      const l = output["ledger"];
      const entries = Array.isArray(l["entries"]) ? (l["entries"] as Record<string, unknown>[]) : [];
      compact["ledgerSummary"] = {
        lawCount: Array.isArray(l["laws"]) ? l["laws"].length : 0,
        entryCount: entries.length,
        assumedCount: entries.filter((e) => e?.["verdict"] === "assumed").length,
        opaqueCount: entries.filter((e) => e?.["verdict"] === "opaque").length,
      };
    }
    return { type: "json", value: compact };
  }

  const compact: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(output)) {
    if (Array.isArray(v) && v.length > previewRows && (k === "values" || k === "tables" || k === "results" || k === "matches" || k === "queries")) {
      compact[k] = v.slice(0, previewRows);
      compact[`${k}Truncated`] = true;
      compact[`${k}Total`] = v.length;
    } else {
      compact[k] = v;
    }
  }
  return { type: "json", value: compact };
}

function estimateExceedsSoftThreshold(
  est: Estimate & { readonly bytes?: bigint | number; readonly compressedBytes?: bigint | number },
  softScanRows: bigint | undefined,
  softScanBytes: bigint | undefined,
): boolean {
  if (softScanRows !== undefined && est.rows > softScanRows) return true;
  if (softScanBytes !== undefined) {
    const rawBytes = est.bytes ?? est.compressedBytes;
    if (rawBytes !== undefined) {
      const estBytes = typeof rawBytes === "bigint" ? rawBytes : BigInt(Math.ceil(rawBytes));
      if (estBytes > softScanBytes) return true;
    }
  }
  return false;
}

/**
 * Emit zero-dependency Vercel AI SDK v5/v6 and Mastra-compatible tool objects
 * (`description`, Standard JSON Schema v1 `inputSchema`, `execute`, `toModelOutput`, and async `needsApproval`)
 * routed through the identical guardrailed `createMcpServer()` pipeline (`@chdf/chdf/mcp`, decision 0244).
 */
export function toAiTools(
  target: SemanticModel<any, any> | SealManifestInput | readonly EndpointSpecInput[] | McpServerOptions,
  options: AiToolsOptions = {},
): Readonly<Record<string, AiTool>> {
  const { serverOpts, filter } = resolveTargetServerOptions(target, options, "toAiTools");
  const softScanRows = parseNonNegLimitBigInt(options.softScanRows, "softScanRows");
  const softScanBytes = parseNonNegLimitBigInt(options.softScanBytes, "softScanBytes");
  const previewRows = options.modelPreviewRows !== undefined
    ? parsePositiveIntOption(options.modelPreviewRows, "modelPreviewRows")
    : DEFAULT_MODEL_PREVIEW_ROWS;
  const maxRows = serverOpts.maxResultRows ?? serverOpts.maxRows ?? DEFAULT_MAX_ROWS;
  const effectivePolicy = buildEffectivePolicy(serverOpts.policy, maxRows);

  const server = createMcpServer(serverOpts);
  let defs = server.listTools();
  if (filter) {
    const allow = new Set(filter);
    defs = defs.filter((d) => allow.has(d.name));
  } else {
    defs = defs.filter(isModelVisibleTool);
  }

  // Build lookup map of registered models for `needsApproval()` dry-run estimates.
  const modelsMap = new Map<string, SemanticModel<any, any>>();
  if (serverOpts.model) modelsMap.set("default", serverOpts.model);
  if (serverOpts.models && isPlain(serverOpts.models)) {
    for (const [k, m] of Object.entries(serverOpts.models)) {
      if (!FORBIDDEN_KEYS.has(k)) modelsMap.set(k, m);
    }
  }
  const modelNames = [...modelsMap.keys()];
  const defaultModel = modelsMap.get("default") ?? (modelNames.length === 1 ? modelsMap.get(modelNames[0]!) : undefined);

  const normalizeArgs = (toolName: string, rawArgs: unknown): Record<string, unknown> => {
    if (!isPlain(rawArgs)) return {};
    if (toolName === "query_semantic_model" && !Object.hasOwn(rawArgs, "request") && Object.hasOwn(rawArgs, "from")) {
      return { request: rawArgs };
    }
    return rawArgs;
  };

  const out: Record<string, AiTool> = {};
  for (const def of defs) {
    const toolName = def.name;
    const inputSchema = makeStandardJsonSchema(def.inputSchema);
    out[toolName] = Object.freeze({
      description: def.description,
      inputSchema,
      async execute(args: Record<string, unknown>, _callOptions?: unknown): Promise<Record<string, unknown>> {
        const res = await server.callTool(toolName, normalizeArgs(toolName, args));
        if (res.isError) {
          const payload = res.structuredContent ?? { code: "E-INTERNAL", message: "Tool execution failed." };
          const code = typeof payload["code"] === "string" ? payload["code"] : "E-INTERNAL";
          const message = typeof payload["message"] === "string" ? payload["message"] : "Tool execution failed.";
          throw new ChdfError(code as ChdfError["code"], message, {
            ...(typeof payload["suggestion"] === "string" ? { suggestion: payload["suggestion"] } : {}),
            ...(payload["estimate"] !== undefined ? { estimate: payload["estimate"] as Estimate } : {}),
          });
        }
        return res.structuredContent ?? {};
      },
      toModelOutput(output: Record<string, unknown>): AiToolModelOutput {
        return summarizeForModelOutput(output, previewRows);
      },
      async needsApproval(args: Record<string, unknown>): Promise<boolean> {
        if ((softScanRows === undefined && softScanBytes === undefined) || !serverOpts.conn) return false;
        const cleanArgs = normalizeArgs(toolName, args);
        try {
          let frame: Frame<any> | undefined;
          if (toolName === "query_semantic_model") {
            const mName = typeof cleanArgs["model"] === "string" && cleanArgs["model"] ? cleanArgs["model"] : undefined;
            const model = mName ? modelsMap.get(mName) : defaultModel;
            const rawReq = cleanArgs["request"];
            if (!model || !isPlain(rawReq)) return false;
            const validation = safeValidateRequest(model, rawReq, effectivePolicy);
            if (!validation.ok) return false;
            frame = fromRequest(model, validation.value, effectivePolicy);
          } else if (toolName === "query_safe_plan" && serverOpts.allowSafePlans === true) {
            if (!("plan" in cleanArgs) || cleanArgs["plan"] === undefined) return false;
            const plan = loadPlan(cleanArgs["plan"], {
              mode: "safe",
              allowFunctions: serverOpts.allowFunctions ?? [],
              ...(serverOpts.maxNodes !== undefined ? { maxNodes: serverOpts.maxNodes } : {}),
              ...(serverOpts.maxDepth !== undefined ? { maxDepth: serverOpts.maxDepth } : {}),
            });
            assertPlanTablesAllowed(plan, effectivePolicy.allowTables);
            frame = serverOpts.conn.frame(plan as never);
          } else if (toolName === "sample_column_values" || toolName === "profile_table") {
            const rawTable = cleanArgs["table"];
            if (typeof rawTable !== "string" || !rawTable.trim()) return false;
            const resolved = resolveCatalogDbTable(
              serverOpts.conn.db as unknown as Record<string, Record<string, unknown>>,
              rawTable,
            );
            if (!tableAllowed(effectivePolicy.allowTables, resolved.database, resolved.table)) return false;
            frame = resolved.handle as Frame<any>;
          }
          if (!frame) return false;
          const attached = serverOpts.conn.attach(frame);
          const est = await attached.estimate();
          return estimateExceedsSoftThreshold(
            est as Estimate & { bytes?: bigint | number; compressedBytes?: bigint | number },
            softScanRows,
            softScanBytes,
          );
        } catch {
          return false;
        }
      },
    });
  }
  return Object.freeze(out);
}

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
  const { serverOpts, filter } = resolveTargetServerOptions(target, options, "toLlmTools");
  const server = createMcpServer(serverOpts);
  let defs = server.listTools();
  if (filter) {
    const allow = new Set(filter);
    defs = defs.filter((d) => allow.has(d.name));
  } else {
    defs = defs.filter(isModelVisibleTool);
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
