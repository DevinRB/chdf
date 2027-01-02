#!/usr/bin/env node
// The `chdf` command-line tool: `pull`, `seal`, `check`, and `doctor` (spec §3.2, §4.6, §12.2).

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { createContext, runInContext } from "node:vm";
import type { Auth, Capabilities, Catalog, CatalogInfo, CatalogSnapshot, CompiledQuery, Connection, FixedDurationInput, FrameInfo, Observations, ParameterOptions, ParamInfo, Profile, SealTarget, SemanticModel, Table, Transport } from "../spec/contracts.ts";
import { catalog, versionOf } from "./catalog.ts";
import { causalCheckOptions } from "./causal.ts";
import { connectLocal, createChdbTransport } from "./chdb.ts";
import { ident } from "./classify.ts";
import { getArrowCodec } from "./codec.ts";
import { cols } from "./cols.ts";
import { buildConnection, connectImpl as connect, connectionSnapshot, connectionTransport, frameTransport } from "./connect.ts";
import { executeDdlStatements, planMigration, seedCatalog, snapshotToDdl } from "./ddl.ts";
import { buildAudienceReportFile } from "./audience-cli.ts";
import { startDevServer } from "./dev.ts";
import { startExploreServer } from "./explore.ts";
import { ChdfError, fail, nearest } from "./errors.ts";
import { Ex, ago, agoDate, all, any, ascSpec as asc, coalesce, concat, concatWs, count, descSpec as desc, dictGetImpl as dictGet, geo, greatest, law, least, literal as lit, now, nthValue, param, ranking, subqueryImpl as subquery, when, windowFunnel, windowSpec as window } from "./expr.ts";
import { externalTable } from "./external.ts";
import { INSPECT, attachCompiledDisplay, formatHumanCount, formatSql, formatTablePreview } from "./format.ts";
import { Fr, execOf, frameFromNode, isFrame, tableRef } from "./frame.ts";
import "./guide-packs.ts";
import { functionDocs, guide, help, lookupDoc, searchDocs } from "./guide.ts";
import { said } from "./info.ts";
import { fromArrow, fromCsv, fromJson, fromNdjson, fromRows, fromTsv, toCsv, toJson, toNdjson, toTsv } from "./io.ts";
import { toLocal } from "./local.ts";
import { evaluateVerifiedQueries, serveMcpStdio, type VerifiedQueryEntry } from "./mcp.ts";
import { partHealth, queryLogSummary, sealedQueryStats, stuckMutations } from "./packs/ops.ts";
import { buildDoctorReport, defaultCapabilities } from "./probe.ts";
import { buildPullQueries, compileTableFilter, diffCatalogs, formatCatalogDiff, fromDdl, FUNCTIONS_WITH_SIGNATURE_SQL, globToLikePattern, isValidTsTypeName, mergeSnapshots, moduleOf, parseOverlay, parseTablePatterns, sameSnapshotContent, snapshotOf, STATEMENTS, typesDirOf, typesOf, type Row, type TableFilter } from "./pull.ts";
import { decodeRowBinaryRaw } from "./rowbinary.ts";
import { verifyReceiptChainAsync, type VerifyReceiptChainAsyncOptions } from "./receipt.ts";
import { emitFelderaSql, planIncrementalization, pruneHashes, seal, sealedTypesOf, type IncrementalizationPreference, type SealableQuery } from "./seal.ts";
import { signManifestAsync } from "./sealed.ts";
import { deltaLakeExpr, detectFileFormat, fileExpr, icebergExpr, openSource, pullIcebergRestCatalog, r2Expr, s3Expr, snapshotFromSource, sqliteExpr, urlExpr, type SourceDescriptor } from "./sources.ts";
import { COMPILER_VERSION, quote } from "./sql.ts";
import { concatBytes, createDirectTransport } from "./transport.ts";
import { ANY, t } from "./types.ts";
import { canonical } from "./value.ts";

const ED25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

async function importEd25519PrivateKeyCli(raw: string): Promise<CryptoKey> {
  const trimmed = raw.trim();
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.importKey !== "function") {
    fail("E-CAPABILITY", "WebCrypto SubtleCrypto is required for Ed25519 manifest signing.");
  }
  const toBuf = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(bytes.byteLength);
    out.set(bytes);
    return out;
  };
  const wrapSeed = (seed: Uint8Array): Uint8Array<ArrayBuffer> => {
    const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.byteLength + seed.byteLength);
    pkcs8.set(ED25519_PKCS8_PREFIX, 0);
    pkcs8.set(seed, ED25519_PKCS8_PREFIX.byteLength);
    return pkcs8;
  };
  const failBadKey = (): never =>
    fail("E-TYPE", "Invalid Ed25519 private key in signing env variable; expected PKCS#8 PEM, PKCS#8 DER base64/hex, or 32-byte seed.");

  let pkcs8: Uint8Array<ArrayBuffer> | undefined;
  const pemMatch = /^-----BEGIN PRIVATE KEY-----\s*([\s\S]+?)\s*-----END PRIVATE KEY-----$/.exec(trimmed);
  if (pemMatch) {
    pkcs8 = toBuf(Buffer.from(pemMatch[1]!.replace(/\s+/g, ""), "base64"));
  } else if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    pkcs8 = wrapSeed(Buffer.from(trimmed, "hex"));
  } else if (/^[0-9a-fA-F]{96}$/.test(trimmed)) {
    pkcs8 = toBuf(Buffer.from(trimmed, "hex"));
  } else if (/^[A-Za-z0-9+/_-]+=*$/.test(trimmed)) {
    const norm = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm.length % 4 === 0 ? norm : norm + "=".repeat(4 - (norm.length % 4));
    const bytes = Buffer.from(pad, "base64");
    if (bytes.byteLength === 32) pkcs8 = wrapSeed(bytes);
    else if (bytes.byteLength >= 46) pkcs8 = toBuf(bytes);
  }
  if (!pkcs8 || pkcs8.byteLength < 46) return failBadKey();
  try {
    return await subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
  } catch {
    return failBadKey();
  }
}

export interface CliIo {
  stdout(text: string): void;
  /** Optional raw binary stdout sink used by `chdf run --arrow` / `--format arrow` (no trailing newline). */
  stdoutBytes?(bytes: Uint8Array): void;
  stderr(text: string): void;
  readStdin?: () => Promise<string> | string;
  /** Optional abort signal used to stop `chdf pull --watch` or `chdf dev` cleanly in tests or host runners. */
  readonly signal?: AbortSignal;
  /** Force pure-TS `--file` fallback without attempting to load optional native `chdb`. */
  readonly disableChdb?: boolean;
  /** Optional interactive input stream for `chdf repl` (defaults to `process.stdin`). */
  readonly input?: NodeJS.ReadableStream;
  /** Optional interactive output stream for `chdf repl` (defaults to `process.stdout`). */
  readonly output?: NodeJS.WritableStream;
}

const DEFAULT_IO: CliIo = {
  stdout: (t) => process.stdout.write(`${t}\n`),
  stdoutBytes: (bytes) => {
    process.stdout.write(bytes);
  },
  stderr: (t) => process.stderr.write(`${t}\n`),
  readStdin: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  },
};

const BOOLEAN_FLAGS = new Set([
  "json",
  "csv",
  "ndjson",
  "arrow",
  "exact",
  "local",
  "password-stdin",
  "token-stdin",
  "require-causal",
  "no-assumptions",
  "fail-on-advisory",
  "fail-on-diff",
  "allow-raw",
  "allow-unsafe-static-keys",
  "public-origin",
  "acknowledge-count-disclosure",
  "strip-governance",
  "profile",
  "no-stats",
  "no-docs",
  "no-types",
  "merge",
  "nosign",
  "help",
  "version",
  "sql",
  "dry-run",
  "chdf-only",
  "sealed",
  "mcp",
  "no-watch",
  "guard",
  "force",
  "pull",
  "check",
  "indexes",
  "allow-safe-plans",
  "apply",
  "allow-destructive",
  "skills",
  "strict",
  "require-signature",
  "verify-bundle",
  "require-receipt-signature",
]);

const OPTIONAL_VALUE_FLAGS = new Set(["watch"]);

const AUTH_FLAGS = ["user", "password", "password-stdin", "key", "token", "token-stdin"] as const;
const SOURCE_FLAGS = ["file", "sqlite-table", "file-format", "format", "compression"] as const;
const REMOTE_PULL_FLAGS = ["s3", "r2", "gcs", "iceberg", "delta-lake", "source-url", "named-collection", "nosign"] as const;

const ALLOWED_FLAGS: Readonly<Record<string, readonly string[]>> = {
  init: ["help", "dir", "url", "db", "databases", "type-name", "pull", "skills", "agent", "force", "dry-run", "now", "json", ...AUTH_FLAGS],
  eval: ["help", "snapshot", "model", "require-causal", "allow-functions", "json"],
  guide: ["help", "search", "json"],
  doctor: ["help", "url", "local", "path", "json", ...AUTH_FLAGS],
  info: ["help", "snapshot", "url", "local", "path", ...SOURCE_FLAGS, "db", "databases", "table", "json", ...AUTH_FLAGS],
  describe: ["help", "url", "local", "path", ...SOURCE_FLAGS, "table", "snapshot", "db", "databases", "columns", "top", "exact", "scan", "window", "json", ...AUTH_FLAGS],
  pull: ["help", "url", "local", "path", ...SOURCE_FLAGS, ...REMOTE_PULL_FLAGS, "iceberg-rest", "warehouse", "env", "namespace", "prefix", "ddl", "db", "databases", "table", "exclude", "overlay", "profile", "profile-rows", "out", "types", "no-types", "types-dir", "module", "type-name", "contracts", "now", "no-stats", "no-docs", "merge", "watch", "check", "json", ...AUTH_FLAGS],
  diff: ["help", "fail-on-diff", "json"],
  migrate: ["help", "from", "to", "url", "local", "path", "db", "databases", "apply", "allow-destructive", "json", ...AUTH_FLAGS],
  seed: ["help", "catalog", "url", "local", "path", "database", "db", "dry-run", "json", ...AUTH_FLAGS],
  seal: ["help", "target", "snapshot", "out", "types", "type-name", "contracts", "no-docs", "format", "static-data", "static-format", "url", "local", "path", "view-db", "view-definer", "reader-role", "mv-db", "server-param", "now", "allow-raw", "allow-unsafe-static-keys", "public-origin", "acknowledge-count-disclosure", "require-causal", "no-assumptions", "fail-on-advisory", "strip-governance", "prune", "sign-key-env", "sign-ed25519-env", "sign-algorithm", "sign-key-id", "json", ...AUTH_FLAGS],
  check: ["help", "snapshot", "now", "require-causal", "no-assumptions", "fail-on-advisory", "json"],
  head: ["help", "url", "local", "path", ...SOURCE_FLAGS, "table", "snapshot", "db", "databases", "columns", "limit", "max-width", "json", "csv", "ndjson", ...AUTH_FLAGS],
  run: ["help", "export", "url", "local", "path", ...SOURCE_FLAGS, "snapshot", "db", "databases", "param", "limit", "max-width", "now", "sql", "dry-run", "json", "csv", "ndjson", "arrow", ...AUTH_FLAGS],
  query: ["help", "url", "local", "path", ...SOURCE_FLAGS, "snapshot", "catalog", "db", "databases", "param", "limit", "max-width", "now", "sql", "json", "csv", "ndjson", "arrow", ...AUTH_FLAGS],
  repl: ["help", "url", "local", "path", ...SOURCE_FLAGS, "snapshot", "catalog", "db", "databases", ...AUTH_FLAGS],
  mcp: ["help", "url", "local", "path", ...SOURCE_FLAGS, "snapshot", "db", "databases", "model", "manifest", "allow-safe-plans", "max-scan-rows", "max-scan-bytes", "max-rows", "require-causal", ...AUTH_FLAGS],
  explain: ["help", "export", "mode", "indexes", "url", "local", "path", ...SOURCE_FLAGS, "snapshot", "db", "databases", "param", "now", "json", ...AUTH_FLAGS],
  top: ["help", "url", "local", "path", "table", "window", "limit", "by", "chdf-only", "sealed", "max-width", "json", ...AUTH_FLAGS],
  audit: ["help", "url", "local", "path", "database", "db", "warn-parts", "limit", "max-width", "json", ...AUTH_FLAGS],
  dev: ["help", "port", "host", "url", "local", "path", "ddl", "seed", "queries", "snapshot", "mcp", "no-watch", "guard", ...AUTH_FLAGS],
  explore: ["help", "port", "host", "title", "tab", "url", "local", "path", "file", "bundle", "key-env", "verify-key", "public-key", "public-key-file", "key-id", "snapshot", "ddl", "table", "limit", ...AUTH_FLAGS],
  studio: ["help", "port", "host", "title", "tab", "url", "local", "path", "file", "bundle", "key-env", "verify-key", "public-key", "public-key-file", "key-id", "snapshot", "ddl", "table", "limit", ...AUTH_FLAGS],
  audience: ["help", "data", "out", "title", "strict", "generated-at", "verify-bundle", "key", "key-env", "public-key", "public-key-file", "key-id", "require-signature", "receipt-hmac-key", "receipt-hmac-key-env", "receipt-public-key", "receipt-public-key-file", "require-receipt-signature", "json"],
  incremental: ["help", "export", "format", "prefer", "lateness", "lateness-column", "view", "mv-db", "mv-table", "mv-view", "refresh", "snapshot", "out", "json"],
  "verify-receipt": ["help", "hmac-key", "hmac-key-env", "public-key", "public-key-file", "expected-genesis", "require-signature", "json"],
};

const SHORT_FLAGS: Readonly<Record<string, string>> = {
  "-h": "help",
  "-v": "version",
  "-u": "url",
  "-f": "file",
  "-n": "limit",
  "-o": "out",
  "-p": "param",
  "-j": "json",
};

const isFlagBoundary = (tok: string | undefined): boolean =>
  tok !== undefined && (tok.startsWith("--") || tok in SHORT_FLAGS || (tok.length >= 3 && tok[0] === "-" && tok[2] === "=" && tok.slice(0, 2) in SHORT_FLAGS));

type ParsedFlags = Record<string, string | boolean>;
type MultiFlags = Record<string, string[]>;

function parseFlags(args: readonly string[]): {
  readonly positional: string[];
  readonly flags: ParsedFlags;
  readonly multiFlags: MultiFlags;
  readonly params: string[];
  readonly unknownShort: string[];
  readonly missingValues: string[];
  readonly invalidBools: [string, string][];
} {
  const positional: string[] = [];
  const flags: ParsedFlags = {};
  const multiFlags: MultiFlags = Object.create(null) as MultiFlags;
  const params: string[] = [];
  const unknownShort: string[] = [];
  const missingValues: string[] = [];
  const invalidBools: [string, string][] = [];
  const recordStringFlag = (key: string, val: string): void => {
    flags[key] = val;
    (multiFlags[key] ??= []).push(val);
  };
  const applyKeyValue = (key: string, val: string): void => {
    if (key === "param") {
      params.push(val);
    } else if (BOOLEAN_FLAGS.has(key)) {
      if (val === "true") flags[key] = true;
      else if (val === "false") flags[key] = false;
      else {
        flags[key] = false;
        invalidBools.push([key, val]);
      }
    } else {
      recordStringFlag(key, val);
    }
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") { positional.push(...args.slice(i + 1)); break; }
    if (a in SHORT_FLAGS) {
      const key = SHORT_FLAGS[a]!;
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        const next = args[i + 1];
        if (next !== undefined && !isFlagBoundary(next)) {
          if (key === "param") params.push(next);
          else recordStringFlag(key, next);
          i++;
        } else {
          flags[key] = true;
          missingValues.push(key);
        }
      }
    } else if (a.length >= 3 && a[0] === "-" && a[2] === "=" && a.slice(0, 2) in SHORT_FLAGS) {
      applyKeyValue(SHORT_FLAGS[a.slice(0, 2)]!, a.slice(3));
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq >= 0) {
        applyKeyValue(a.slice(2, eq), a.slice(eq + 1));
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (OPTIONAL_VALUE_FLAGS.has(key)) {
          if (next !== undefined && /^\d+$/.test(next)) {
            recordStringFlag(key, next);
            i++;
          } else {
            flags[key] = true;
          }
        } else if (key === "param") {
          if (next !== undefined && !isFlagBoundary(next)) {
            params.push(next);
            i++;
          } else {
            flags[key] = true;
            missingValues.push(key);
          }
        } else if (next !== undefined && !isFlagBoundary(next)) {
          recordStringFlag(key, next);
          i++;
        } else {
          flags[key] = true;
          missingValues.push(key);
        }
      }
    } else if (a.length > 1 && a.startsWith("-") && !/^-\d/.test(a)) {
      unknownShort.push(a);
    } else {
      positional.push(a);
    }
  }
  return { positional, flags, multiFlags, params, unknownShort, missingValues, invalidBools };
}

function validateCommandFlags(
  cmd: string,
  flags: ParsedFlags,
  params: readonly string[],
  unknownShort: readonly string[],
  missingValues: readonly string[],
  invalidBools: readonly (readonly [string, string])[],
): void {
  if (unknownShort.length > 0) {
    fail("E-TYPE", `Unknown flag ${unknownShort[0]} for chdf ${cmd}.`, {
      suggestion: `Run "chdf ${cmd} --help" to see supported options.`,
    });
  }
  const allowed = ALLOWED_FLAGS[cmd];
  if (allowed) {
    const allowedSet = new Set(allowed);
    const checkKey = (key: string): void => {
      if (allowedSet.has(key)) return;
      const near = nearest(key, allowed);
      fail("E-TYPE", `Unknown flag --${key} for chdf ${cmd}.`, {
        suggestion: `${near ? `Did you mean --${near}? ` : ""}Run "chdf ${cmd} --help" to see supported options.`,
      });
    };
    for (const key of Object.keys(flags)) checkKey(key);
    if (params.length > 0) checkKey("param");
  }
  if (invalidBools.length > 0) {
    const [key, val] = invalidBools[0]!;
    fail("E-TYPE", `Flag --${key} expects "true" or "false", got ${JSON.stringify(val)}.`);
  }
  if (missingValues.length > 0) {
    fail("E-TYPE", `--${missingValues[0]!} requires a value.`);
  }
  const activeFormats = (["json", "csv", "ndjson", "arrow"] as const).filter((f) => flags[f] === true);
  if (activeFormats.length > 1) {
    fail("E-TYPE", `Cannot combine mutually exclusive output format flags: ${activeFormats.map((f) => `--${f}`).join(", ")}.`);
  }
}

const strFlag = (flags: ParsedFlags, name: string): string | undefined => {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
};

const multiStrFlag = (multiFlags: MultiFlags, ...names: readonly string[]): readonly string[] => {
  const out: string[] = [];
  for (const name of names) {
    const vals = multiFlags[name];
    if (vals) out.push(...vals);
  }
  return out;
};

const dbListFromFlags = (multiFlags: MultiFlags): string[] | undefined => {
  const raw = multiStrFlag(multiFlags, "db", "databases");
  if (!raw.length) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    for (const part of entry.split(",")) {
      const clean = part.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out.length > 0 ? out : undefined;
};

const columnsFromFlags = (multiFlags: MultiFlags): string[] | undefined => {
  const raw = multiStrFlag(multiFlags, "columns");
  if (!raw.length) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    for (const part of entry.split(",")) {
      const clean = part.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out.length > 0 ? out : undefined;
};

const jsonReplacer = (_key: string, value: unknown): unknown => (typeof value === "bigint" ? value.toString() : value);

function parseNonNegIntFlag(flags: ParsedFlags, name: string, fallback: number, cmdName: string): number {
  if (flags[name] === undefined) return fallback;
  const raw = strFlag(flags, name);
  const parsed = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) fail("E-TYPE", `chdf ${cmdName} --${name} must be a non-negative integer.`);
  return parsed;
}

const CLI_MIN_SAFE_BIGINT = -9_007_199_254_740_991n;
const CLI_MAX_SAFE_BIGINT = 9_007_199_254_740_991n;
const CLI_INT_RE = /^-?(?:0|[1-9]\d*)$/;
const CLI_FLOAT_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+(?:[eE][+-]?\d+)?|[eE][+-]?\d+)$/;
const CLI_INVALID_ARRAY_ITEM = Symbol("invalid-array-item");

function parseSpecialFloat(raw: string): number | undefined {
  switch (raw.toLowerCase()) {
    case "nan": return Number.NaN;
    case "inf":
    case "+inf":
    case "infinity":
    case "+infinity": return Number.POSITIVE_INFINITY;
    case "-inf":
    case "-infinity": return Number.NEGATIVE_INFINITY;
    default: return undefined;
  }
}

function splitArrayItems(raw: string): string[] | undefined {
  if (!raw.startsWith("[") || !raw.endsWith("]")) return undefined;
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const out: string[] = [];
  let depth = 0;
  let inString = false;
  let escape = false;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "[" || ch === "{") {
      depth++;
    } else if (ch === "]" || ch === "}") {
      depth--;
      if (depth < 0) return undefined;
    } else if (ch === "," && depth === 0) {
      const item = inner.slice(start, i).trim();
      if (!item) return undefined;
      out.push(item);
      start = i + 1;
    }
  }
  if (inString || depth !== 0) return undefined;
  const tail = inner.slice(start).trim();
  if (!tail) return undefined;
  out.push(tail);
  return out;
}

function unwrapWrapperText(rawType: string): { readonly base: string; readonly nullable: boolean } {
  let s = rawType.trim();
  let nullable = false;
  for (;;) {
    if (s.startsWith("Nullable(") && s.endsWith(")")) {
      nullable = true;
      s = s.slice(9, -1).trim();
    } else if (s.startsWith("LowCardinality(") && s.endsWith(")")) {
      s = s.slice(15, -1).trim();
    } else {
      break;
    }
  }
  return { base: s, nullable };
}

function parseSingleTypedParam(raw: string, baseType: string, isNullable: boolean): unknown {
  if (raw === "null" && isNullable) return null;
  if (/^U?Int(64|128|256)$/.test(baseType)) {
    if (CLI_INT_RE.test(raw)) return BigInt(raw);
    return raw;
  }
  if (/^U?Int(8|16|32)$/.test(baseType)) {
    if (CLI_INT_RE.test(raw)) {
      const bi = BigInt(raw);
      return bi >= CLI_MIN_SAFE_BIGINT && bi <= CLI_MAX_SAFE_BIGINT ? Number(raw) : bi;
    }
    return raw;
  }
  if (/^Float(32|64)$/.test(baseType)) {
    const special = parseSpecialFloat(raw);
    if (special !== undefined) return special;
    if (CLI_INT_RE.test(raw) || CLI_FLOAT_RE.test(raw)) return Number(raw);
    return raw;
  }
  if (baseType === "Bool") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    return raw;
  }
  // String, FixedString, Decimal, Date, Date32, DateTime, DateTime64, UUID, IPv4, IPv6, Enum*:
  // preserve exact string text (e.g. leading-zero zip codes "02139", decimal "12.50", dates).
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
}

function parseTypedArrayElement(tok: string, rawType: string): unknown {
  const { base, nullable } = unwrapWrapperText(rawType);
  if (base.startsWith("Array(") && base.endsWith(")")) {
    const nested = parseTypedArray(tok, base.slice(6, -1).trim());
    if (nested === CLI_INVALID_ARRAY_ITEM) return CLI_INVALID_ARRAY_ITEM;
    return nested;
  }
  if (tok === "null") return null;
  if (tok.startsWith('"') && tok.endsWith('"')) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(tok);
    } catch {
      return CLI_INVALID_ARRAY_ITEM;
    }
    if (typeof decoded === "string" && (/^U?Int(8|16|32|64|128|256)$/.test(base) || /^Float(32|64)$/.test(base) || base === "Bool")) {
      return parseSingleTypedParam(decoded, base, false);
    }
    return decoded;
  }
  if (tok.startsWith("{") && tok.endsWith("}")) {
    try { return JSON.parse(tok); } catch { return CLI_INVALID_ARRAY_ITEM; }
  }
  if (tok.startsWith("[") && tok.endsWith("]")) {
    const nested = parseUntypedArray(tok);
    return nested === CLI_INVALID_ARRAY_ITEM ? CLI_INVALID_ARRAY_ITEM : nested;
  }
  if (tok === "true" || tok === "false" || CLI_INT_RE.test(tok) || CLI_FLOAT_RE.test(tok) || parseSpecialFloat(tok) !== undefined) {
    return parseSingleTypedParam(tok, base, nullable);
  }
  return CLI_INVALID_ARRAY_ITEM;
}

function parseTypedArray(raw: string, elemType: string): unknown[] | typeof CLI_INVALID_ARRAY_ITEM {
  const items = splitArrayItems(raw);
  if (items === undefined) return CLI_INVALID_ARRAY_ITEM;
  const out: unknown[] = [];
  for (const tok of items) {
    const parsed = parseTypedArrayElement(tok, elemType);
    if (parsed === CLI_INVALID_ARRAY_ITEM) return CLI_INVALID_ARRAY_ITEM;
    out.push(parsed);
  }
  return out;
}

function parseUntypedArray(raw: string): unknown[] | typeof CLI_INVALID_ARRAY_ITEM {
  const items = splitArrayItems(raw);
  if (items === undefined) return CLI_INVALID_ARRAY_ITEM;
  const out: unknown[] = [];
  for (const tok of items) {
    if (tok === "null") {
      out.push(null);
    } else if (tok === "true") {
      out.push(true);
    } else if (tok === "false") {
      out.push(false);
    } else if (tok === "NaN") {
      out.push(Number.NaN);
    } else if (tok === "Infinity") {
      out.push(Number.POSITIVE_INFINITY);
    } else if (tok === "-Infinity") {
      out.push(Number.NEGATIVE_INFINITY);
    } else if (CLI_INT_RE.test(tok)) {
      const bi = BigInt(tok);
      out.push(bi >= CLI_MIN_SAFE_BIGINT && bi <= CLI_MAX_SAFE_BIGINT ? Number(tok) : bi);
    } else if (CLI_FLOAT_RE.test(tok)) {
      const n = Number(tok);
      out.push(Number.isFinite(n) ? n : tok);
    } else if (tok.startsWith('"') && tok.endsWith('"')) {
      try { out.push(JSON.parse(tok)); } catch { return CLI_INVALID_ARRAY_ITEM; }
    } else if (tok.startsWith("[") && tok.endsWith("]")) {
      const nested = parseUntypedArray(tok);
      if (nested === CLI_INVALID_ARRAY_ITEM) return CLI_INVALID_ARRAY_ITEM;
      out.push(nested);
    } else if (tok.startsWith("{") && tok.endsWith("}")) {
      try { out.push(JSON.parse(tok)); } catch { return CLI_INVALID_ARRAY_ITEM; }
    } else {
      return CLI_INVALID_ARRAY_ITEM;
    }
  }
  return out;
}

function parseUntypedParamValue(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (raw === "NaN") return Number.NaN;
  if (raw === "Infinity") return Number.POSITIVE_INFINITY;
  if (raw === "-Infinity") return Number.NEGATIVE_INFINITY;
  if (CLI_INT_RE.test(raw)) {
    const bi = BigInt(raw);
    return bi >= CLI_MIN_SAFE_BIGINT && bi <= CLI_MAX_SAFE_BIGINT ? Number(raw) : bi;
  }
  if (CLI_FLOAT_RE.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) ? n : raw;
  }
  if (raw.startsWith("[") && raw.endsWith("]")) {
    const parsed = parseUntypedArray(raw);
    if (parsed !== CLI_INVALID_ARRAY_ITEM) return parsed;
    return raw;
  }
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
}

export function parseParamEntries(entries: readonly string[], unbound?: readonly ParamInfo[]): Record<string, unknown> {
  const byName = new Map<string, ParamInfo>((unbound ?? []).map((u) => [String(u.name), u]));
  const seen = new Set<string>();
  const out: Record<string, unknown> = {};
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq <= 0) fail("E-TYPE", `Invalid --param ${JSON.stringify(entry)}; expected name=value.`);
    const key = entry.slice(0, eq).trim();
    const raw = entry.slice(eq + 1);
    if (!key) fail("E-TYPE", `Invalid --param ${JSON.stringify(entry)}; parameter name cannot be empty.`);
    if (seen.has(key)) {
      fail("E-TYPE", `Duplicate --param ${JSON.stringify(key)}; each parameter may be specified at most once.`);
    }
    seen.add(key);
    const target = byName.get(key);
    if (target) {
      const { base, nullable } = unwrapWrapperText(target.type);
      const isArr = base.startsWith("Array(") && base.endsWith(")");
      if ((target.many || isArr) && raw.startsWith("[") && raw.endsWith("]")) {
        const elemType = isArr ? base.slice(6, -1).trim() : target.type;
        const parsed = parseTypedArray(raw, elemType);
        out[key] = parsed === CLI_INVALID_ARRAY_ITEM ? raw : parsed;
      } else {
        out[key] = parseSingleTypedParam(raw, base, nullable);
      }
    } else {
      out[key] = parseUntypedParamValue(raw);
    }
  }
  return out;
}

function formatTableOutput(table: Table, flags: ParsedFlags, maxColWidth: number, outFmt?: string): string {
  const fmt =
    outFmt ??
    (flags["json"] === true ? "json" : flags["csv"] === true ? "csv" : flags["ndjson"] === true ? "ndjson" : "table");
  if (fmt === "json") return toJson(table, { pretty: true });
  if (fmt === "csv") return toCsv(table);
  if (fmt === "tsv") return toTsv(table);
  if (fmt === "ndjson") return toNdjson(table);
  if (fmt === "markdown") return table.toMarkdown();
  return formatTablePreview(table as never, { maxRows: table.numRows, maxColWidth });
}

function writeArrowOutput(table: Table, io: CliIo): void {
  const codec = getArrowCodec();
  if (!codec) fail("E-CAPABILITY", "ArrowStream encoding requires @chdf/chdf/arrow to be registered.");
  const bytes = codec.encode(table);
  if (io.stdoutBytes) io.stdoutBytes(bytes);
  else process.stdout.write(bytes);
}

function isTableLike(v: unknown): v is Table {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as Table).col === "function" &&
    Array.isArray((v as Table).columns) &&
    typeof (v as Table).numRows === "number"
  );
}

function isLocalFrameLike(v: unknown): v is { head(n?: number): Table; collect(): Table } {
  return (
    v !== null &&
    typeof v === "object" &&
    !isFrame(v) &&
    typeof (v as { head?: unknown }).head === "function" &&
    typeof (v as { collect?: unknown }).collect === "function"
  );
}

function formatAlignedTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const fmt = (cells: readonly string[]): string => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  return [fmt(headers), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(fmt)].join("\n");
}

function formatRmvRefreshText(viewMeta: CatalogInfo["tables"][number]["viewMeta"]): string {
  const r = viewMeta?.refresh;
  if (!r) return "";
  const cadence = `${r.mode.toUpperCase()} ${r.interval}${r.offset ? ` OFFSET ${r.offset}` : ""}`;
  return [cadence, r.empty ? "EMPTY" : "", r.append ? "APPEND" : ""].filter(Boolean).join(", ");
}

export function formatCatalogInfoText(info: CatalogInfo, dictCount = 0): string {
  const header = `Catalog (${info.tables.length} table(s)${dictCount ? `, ${dictCount} dictionary(ies)` : ""})`;
  if (!info.tables.length) return `${header}\n(no tables)`;
  const rows = info.tables.map((t) => [
    `${t.database}.${t.table}`,
    t.engine ?? "",
    t.rows !== undefined ? formatHumanCount(BigInt(t.rows)) : "",
    t.columns !== undefined ? String(t.columns) : "-",
    t.sortingKey.join(", "),
    t.comment ?? "",
  ]);
  const sections = [`${header}\n\n${formatAlignedTable(["table", "engine", "rows", "cols", "sortingKey", "comment"], rows)}`];
  const viewLines = info.tables
    .filter((t) => t.isView || t.rmvSourceView)
    .map((t) => {
      const tags: string[] = [];
      if (t.isView) {
        const refreshText = t.viewKind === "refreshable" ? formatRmvRefreshText(t.viewMeta) : "";
        const label = t.viewKind === "refreshable" ? (refreshText ? `refreshable MV (${refreshText})` : "refreshable MV")
          : t.viewKind === "materialized" ? "materialized view"
          : t.viewKind === "live" ? "live view"
          : t.viewKind === "window" ? "window view"
          : "view";
        tags.push(label);
      }
      if (t.rmvSourceView) {
        const rmv = t.rmvSourceView;
        const detail = [rmv.cadence, rmv.append ? "APPEND" : ""].filter(Boolean).join(", ");
        tags.push(`populated by RMV ${rmv.database}.${rmv.view}${detail ? ` (${detail})` : ""}`);
      }
      return `  ${t.database}.${t.table}: ${tags.join("; ")}`;
    });
  if (viewLines.length) sections.push(`views & rmvs:\n${viewLines.join("\n")}`);
  const metaLines: string[] = [];
  for (const t of info.tables) {
    const tags: string[] = [];
    if (t.concordance) tags.push("concordance");
    if (t.identifiers?.length) tags.push(`identifiers: ${t.identifiers.map(([c, s]) => `${c}=${s}`).join(", ")}`);
    if (t.projections?.length) tags.push(`projections: ${t.projections.map((p) => p.name).join(", ")}`);
    if (t.skipIndexes?.length) tags.push(`skip indexes: ${t.skipIndexes.map((idx) => `${idx.name}(${idx.type})`).join(", ")}`);
    if (tags.length) metaLines.push(`  ${t.database}.${t.table}: ${tags.join("; ")}`);
  }
  if (metaLines.length) sections.push(`metadata:\n${metaLines.join("\n")}`);
  return sections.join("\n\n");
}

function formatFrameInfoText(title: string, info: FrameInfo): string {
  const rows = info.fields.map((f) => {
    const keyFlags = [
      f.keys?.primary ? "PK" : "",
      f.keys?.sorting ? "SK" : "",
      f.keys?.partition ? "PART" : "",
      f.keys?.sampling ? "SAMP" : "",
    ].filter(Boolean).join(",");
    const roleTags = [...f.roles, ...(f.identifierScheme ? [`identifier(${f.identifierScheme})`] : [])];
    return [
      f.name,
      f.typeText ?? "",
      keyFlags,
      roleTags.join(", "),
      said(f.domain),
      f.comment ?? "",
    ];
  });
  const sections = [`${title} (${info.fields.length} column(s))\n\n${formatAlignedTable(["column", "type", "keys", "roles", "domain", "comment"], rows)}`];
  if (info.concordance) sections.push("concordance: true");
  if (info.sources?.some((s) => s.isView || s.rmvSourceView || s.projections?.length || s.skipIndexes?.length)) {
    const sourceLines = info.sources.map((s) => {
      const tags: string[] = [];
      if (s.isView) {
        const refreshText = s.viewKind === "refreshable" ? formatRmvRefreshText(s.viewMeta) : "";
        tags.push(
          s.viewKind === "refreshable" ? (refreshText ? `refreshable MV (${refreshText})` : "refreshable MV")
            : s.viewKind === "materialized" ? "materialized view"
            : s.viewKind === "live" ? "live view"
            : s.viewKind === "window" ? "window view"
            : "view",
        );
      } else {
        tags.push(s.engine);
      }
      if (s.rmvSourceView) {
        const rmv = s.rmvSourceView;
        const detail = [rmv.cadence, rmv.append ? "APPEND" : ""].filter(Boolean).join(", ");
        tags.push(`populated by RMV ${rmv.database}.${rmv.view}${detail ? ` (${detail})` : ""}`);
      }
      if (s.projections?.length) tags.push(`projections: ${s.projections.map((p) => p.name).join(", ")}`);
      if (s.skipIndexes?.length) tags.push(`skip indexes: ${s.skipIndexes.map((idx) => `${idx.name}(${idx.type})`).join(", ")}`);
      return `  ${s.database}.${s.table} (${tags.join("; ")})`;
    });
    sections.push(`sources:\n${sourceLines.join("\n")}`);
  }
  return sections.join("\n\n");
}

function formatProfileText(title: string, profile: Profile): string {
  const head = [
    `${title} — ${formatHumanCount(profile.rows)} row(s), complete=${String(profile.complete)}`,
    profile.meta.asOf ? `asOf=${profile.meta.asOf}` : "",
  ].filter(Boolean).join(", ");
  const rows = profile.columns.map((c) => [
    c.column,
    c.typeText,
    String(c.nulls),
    c.nans !== undefined ? String(c.nans) : "",
    `${c.distinct.count}${c.distinct.exact ? "" : "~"}`,
    c.min ?? "",
    c.max ?? "",
    c.mean !== undefined ? Number(c.mean.toPrecision(6)).toString() : "",
    c.top.slice(0, 3).map((v) => `${v.value === null ? "NULL" : String(v.value)}${v.count !== undefined ? `(${v.count})` : ""}`).join(", "),
  ]);
  return `${head}\n\n${formatAlignedTable(["column", "type", "nulls", "nans", "distinct", "min", "max", "mean", "top"], rows)}`;
}

function resolveCliSnapshot(
  flags: ParsedFlags,
  options: { readonly allowAuto?: boolean; readonly allowEnv?: boolean } = {},
): { readonly path: string; readonly source: "flag" | "env" | "auto" } | undefined {
  const explicit = strFlag(flags, "snapshot");
  if (explicit !== undefined) return { path: explicit, source: "flag" };
  if (options.allowEnv !== false) {
    const envSnap = process.env["CHDF_SNAPSHOT"]?.trim();
    if (envSnap) return { path: envSnap, source: "env" };
  }
  if (options.allowAuto !== false) {
    const autoPath = resolve("catalog.json");
    if (existsSync(autoPath)) return { path: autoPath, source: "auto" };
  }
  return undefined;
}

function loadCliSnapshot(resolved: { readonly path: string; readonly source: "flag" | "env" | "auto" }): CatalogSnapshot | undefined {
  if (resolved.source === "auto") {
    try {
      const parsed = JSON.parse(readFileSync(resolve(resolved.path), "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as { tables?: unknown }).tables)) {
        return parsed as CatalogSnapshot;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  return JSON.parse(readFileSync(resolve(resolved.path), "utf8")) as CatalogSnapshot;
}

function envDatabaseList(): string[] | undefined {
  const raw = process.env["CHDF_DATABASE"]?.trim();
  if (!raw) return undefined;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function snapshotContainsTable(snap: CatalogSnapshot, rawTable: string, defaultDb?: string): boolean {
  const dot = rawTable.indexOf(".");
  if (dot >= 0) {
    const db = rawTable.slice(0, dot);
    const tbl = rawTable.slice(dot + 1);
    return snap.tables.some((tb) => tb.database === db && tb.table === tbl);
  }
  if (defaultDb && snap.tables.some((tb) => tb.database === defaultDb && tb.table === rawTable)) return true;
  return snap.tables.some((tb) => tb.table === rawTable);
}

function resolveTableTarget(
  dbMap: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  rawTable: string,
  defaultDb?: string,
): { readonly database: string; readonly table: string; readonly handle: unknown } {
  const dot = rawTable.indexOf(".");
  if (dot >= 0) {
    const database = rawTable.slice(0, dot);
    const table = rawTable.slice(dot + 1);
    const handle = dbMap[database]?.[table];
    if (!handle) fail("E-NAME", `Table ${JSON.stringify(rawTable)} was not found in the catalog.`);
    return { database, table, handle };
  }
  if (defaultDb && dbMap[defaultDb] && Object.hasOwn(dbMap[defaultDb]!, rawTable)) {
    return { database: defaultDb, table: rawTable, handle: dbMap[defaultDb]![rawTable] };
  }
  const matches: { database: string; table: string; handle: unknown }[] = [];
  for (const [database, tables] of Object.entries(dbMap)) {
    if (Object.hasOwn(tables, rawTable)) matches.push({ database, table: rawTable, handle: tables[rawTable] });
  }
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    fail("E-NAME", `Table ${JSON.stringify(rawTable)} is ambiguous across databases: ${matches.map((m) => `${m.database}.${m.table}`).join(", ")}.`, {
      suggestion: `Qualify the table name as <database>.${rawTable}.`,
    });
  }
  fail("E-NAME", `Table ${JSON.stringify(rawTable)} was not found in the catalog.`);
}

async function readCliStdin(io: CliIo): Promise<string> {
  const raw = io.readStdin ? await io.readStdin() : await DEFAULT_IO.readStdin!();
  return raw.replace(/(?:\r?\n)+$/, "");
}

async function authFromFlags(flags: ParsedFlags, io: CliIo): Promise<Auth | undefined> {
  const user = strFlag(flags, "user") ?? process.env["CHDF_USER"];
  const argvPassword = strFlag(flags, "password");
  const argvToken = strFlag(flags, "token");
  const passwordStdin = flags["password-stdin"] === true;
  const tokenStdin = flags["token-stdin"] === true;

  if (argvPassword !== undefined && passwordStdin) {
    fail("E-TYPE", "Cannot combine --password and --password-stdin.");
  }
  if (argvToken !== undefined && tokenStdin) {
    fail("E-TYPE", "Cannot combine --token and --token-stdin.");
  }
  if (passwordStdin && tokenStdin) {
    fail("E-TYPE", "Cannot read both --password-stdin and --token-stdin from stdin.");
  }
  if (argvPassword !== undefined) {
    io.stderr("Warning: --password on the command line exposes secrets in process listings; use --password-stdin or CHDF_PASSWORD instead.");
  }
  if (argvToken !== undefined) {
    io.stderr("Warning: --token on the command line exposes secrets in process listings; use --token-stdin or CHDF_TOKEN instead.");
  }

  let token = argvToken ?? process.env["CHDF_TOKEN"];
  if (tokenStdin) {
    token = await readCliStdin(io);
    if (!token) fail("E-TYPE", "--token-stdin received an empty token on stdin.");
  }
  let password = argvPassword ?? process.env["CHDF_PASSWORD"];
  if (passwordStdin) {
    if (!user) fail("E-TYPE", "--password-stdin requires --user or CHDF_USER.");
    password = await readCliStdin(io);
  }

  const key = strFlag(flags, "key") ?? process.env["CHDF_KEY"];
  if (token) return { token: async () => token };
  if (user && key !== undefined) return { headers: { user, key } };
  if (user) return { basic: { user, password: password ?? "" } };
  return undefined;
}

async function queryTextRows(
  transport: Transport,
  sql: string,
  params: readonly { readonly name: string; readonly type: string; readonly value: unknown }[] = [],
  settings: readonly (readonly [string, string])[] = [],
): Promise<Row[]> {
  const query = {
    planHash: "cli",
    irVersion: "0.5.0",
    compilerVersion: "0.0.0",
    sql,
    wireSql: `${sql} FORMAT RowBinaryWithNamesAndTypes`,
    codec: "row_binary",
    params: params as CompiledQuery["params"],
    unbound: [],
    settings: settings as CompiledQuery["settings"],
    opaque: [],
    map: [],
    relative: [],
    checks: [],
    ledger: { laws: [], entries: [] },
  } as unknown as CompiledQuery;
  attachCompiledDisplay(query);
  const res = await transport.execute({ queryId: `chdf-cli-${randomUUID()}`, query, small: true });
  const chunks: Uint8Array[] = [];
  for await (const c of res.batches) chunks.push(c);
  const decoded = decodeRowBinaryRaw(concatBytes(chunks));
  const out: Row[] = [];
  for (let r = 0; r < decoded.rows; r++) {
    const row: Record<string, string | null> = {};
    for (let c = 0; c < decoded.columns.length; c++) {
      const col = decoded.columns[c]!;
      const isNull = col.validity && ((col.validity[r >> 3]! >> (r & 7)) & 1) === 0;
      row[col.info.name] = isNull ? null : String(col.readValue(r));
    }
    out.push(row);
  }
  return out;
}

async function openSnapshotConnection(
  snap: CatalogSnapshot,
  local: boolean,
  chdbPath: string | undefined,
  url: string | undefined,
  auth: Auth | undefined,
  nowClock: { readonly now?: () => string } = {},
): Promise<Connection> {
  const transport = local
    ? createChdbTransport({ path: chdbPath })
    : createDirectTransport({ url: url!, ...(auth ? { auth } : {}) });
  try {
    const { capabilities } = await transport.probe();
    return buildConnection(snap, capabilities, transport, {
      endpoint: url ?? "chdb://memory",
      ...(auth ? { auth } : {}),
      ...nowClock,
    });
  } catch (err) {
    if ("close" in transport && typeof transport.close === "function") {
      await transport.close().catch(() => {});
    }
    throw err;
  }
}

async function importUserModule(entryPath: string): Promise<Record<string, unknown>> {
  const abs = resolve(entryPath);
  try {
    return (await import(pathToFileURL(abs).href)) as Record<string, unknown>;
  } catch (err: unknown) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
    const msg = err instanceof Error ? err.message : String(err);
    if (code === "ERR_MODULE_NOT_FOUND") {
      fail("E-TYPE", `Could not load module ${JSON.stringify(entryPath)}: ${msg}`, {
        suggestion: "Check the file path and ensure relative ESM imports include explicit extensions (e.g. .ts or .js).",
      });
    }
    if (
      code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" ||
      code === "ERR_UNKNOWN_FILE_EXTENSION" ||
      (entryPath.endsWith(".ts") && err instanceof SyntaxError)
    ) {
      fail("E-TYPE", `Could not execute TypeScript module ${JSON.stringify(entryPath)}: ${msg}`, {
        suggestion: "Use Node 22.18+ (erasable TypeScript syntax) or run with NODE_OPTIONS=--experimental-transform-types.",
      });
    }
    throw err;
  }
}

async function loadQueryModule(entryPath: string): Promise<{
  readonly queries: Record<string, SealableQuery>;
  readonly parameterOptions?: ParameterOptions;
}> {
  const mod = await importUserModule(entryPath);
  const parameterOptions = mod["parameterOptions"] as ParameterOptions | undefined;
  const candidate = (mod["queries"] ?? mod["default"]) as unknown;
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate) && !isFrame(candidate)) {
    return { queries: candidate as Record<string, SealableQuery>, ...(parameterOptions ? { parameterOptions } : {}) };
  }
  const queries: Record<string, SealableQuery> = {};
  for (const [k, v] of Object.entries(mod)) {
    if (k === "parameterOptions" || k === "default") continue;
    if (isFrame(v) || typeof v === "function") queries[k] = v as SealableQuery;
  }
  if (!Object.keys(queries).length && Object.hasOwn(mod, "default")) {
    const def = mod["default"];
    if (isFrame(def) || typeof def === "function") {
      queries["default"] = def as SealableQuery;
    }
  }
  if (!Object.keys(queries).length) fail("E-TYPE", `Module ${entryPath} exported no Frame queries.`);
  return { queries, ...(parameterOptions ? { parameterOptions } : {}) };
}

function snapNowNs(nowNs: bigint, frame: Fr): bigint {
  const q = frame.toIR().quantize;
  if (!q) return nowNs;
  const step = BigInt(q.ns);
  const over = ((nowNs % step) + step) % step;
  return nowNs - over;
}

function freezeRelativeTime(value: unknown, nowNs: bigint): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = freezeRelativeTime(item, nowNs);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  const rec = value as Record<string, unknown>;
  if (rec["kind"] === "relativeTime" && rec["back"] && typeof rec["back"] === "object") {
    const backNs = BigInt((rec["back"] as { readonly ns: string }).ns);
    const ticks = nowNs - backNs;
    if (ticks < -(1n << 63n) || ticks > (1n << 63n) - 1n) {
      fail("E-TYPE", `Relative time offset ${backNs.toString()} ns is outside the range of DateTime64(9, 'UTC').`);
    }
    const tz = rec["date"];
    if (typeof tz === "string") {
      const before = ticks - 1n;
      const beforeMs = Number(before >= 0n ? before / 1_000_000n : (before - 999_999n) / 1_000_000n);
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        calendar: "iso8601",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(new Date(beforeMs));
      const y = Number(parts.find((p) => p.type === "year")!.value);
      const m = Number(parts.find((p) => p.type === "month")!.value);
      const d = Number(parts.find((p) => p.type === "day")!.value);
      const baseUtc = new Date(Date.UTC(2000, 0, 1));
      baseUtc.setUTCFullYear(y, m - 1, d + 1);
      const nextDay = baseUtc.toISOString().slice(0, 10);
      const canonicalDays = canonical(nextDay, t.Date32.rt, "chdf --now") as string;
      return { kind: "lit", type: "Date32", value: canonicalDays };
    }
    return { kind: "lit", type: "DateTime64(9, 'UTC')", value: ticks.toString() };
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    const next = freezeRelativeTime(v, nowNs);
    if (next !== v) changed = true;
    out[k] = next;
  }
  return changed ? out : value;
}

export interface ResolvedConnectionTarget {
  readonly mode: "local" | "remote" | "none";
  readonly path: string;
  readonly url?: string;
  readonly source: "flag" | "env" | "none";
  readonly explicit: boolean;
}

/** Parse a `chdb://` URL into a local chDB path (`":memory:"`, absolute, or relative path). */
export function parseChdbUrl(rawUrl: string): string | undefined {
  if (!/^chdb:\/\//i.test(rawUrl)) return undefined;
  let rest = rawUrl.slice("chdb://".length);
  if (/%[0-9A-Fa-f]{2}/.test(rest)) {
    try {
      rest = decodeURIComponent(rest);
    } catch {
      // Keep raw path when percent-decoding fails.
    }
  }
  return !rest || rest === "memory" || rest === ":memory:" || rest === "/:memory:" ? ":memory:" : rest;
}

/**
 * Resolve connection target consistently across all CLI commands:
 * - Rejects contradictory `--local` + `--url` or `--path` + `--url` (`E-TYPE`).
 * - `--local` or `--path` forces embedded `connectLocal()` and ignores `CHDF_URL`.
 * - `--url` and `CHDF_URL` parse `chdb://...` into embedded local mode (`mode: "local"`).
 * - Falls back to `CHDF_URL` only when neither `--local`, `--path`, nor `--url` was passed (unless `ignoreEnv` is true).
 */
export function resolveConnectionTarget(
  flags: ParsedFlags,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly ignoreEnv?: boolean } = {},
): ResolvedConnectionTarget {
  const rawUrlFlag = strFlag(flags, "url");
  const explicitLocalFlag = flags["local"] === true;
  const explicitPath = strFlag(flags, "path");

  if (explicitLocalFlag && rawUrlFlag !== undefined) {
    fail("E-TYPE", "Cannot combine --local with --url.");
  }
  if (explicitPath !== undefined && rawUrlFlag !== undefined) {
    fail("E-TYPE", "Cannot combine --path with --url.");
  }

  if (explicitLocalFlag || explicitPath !== undefined) {
    return {
      mode: "local",
      path: explicitPath ?? ":memory:",
      source: "flag",
      explicit: true,
    };
  }

  if (rawUrlFlag !== undefined) {
    const trimmed = rawUrlFlag.trim();
    const chdbPath = parseChdbUrl(trimmed);
    if (chdbPath !== undefined) {
      return {
        mode: "local",
        path: chdbPath,
        url: trimmed,
        source: "flag",
        explicit: true,
      };
    }
    return {
      mode: "remote",
      path: ":memory:",
      url: trimmed,
      source: "flag",
      explicit: true,
    };
  }

  if (!options.ignoreEnv) {
    const envUrl = env["CHDF_URL"]?.trim();
    if (envUrl) {
      const chdbPath = parseChdbUrl(envUrl);
      if (chdbPath !== undefined) {
        return {
          mode: "local",
          path: chdbPath,
          url: envUrl,
          source: "env",
          explicit: false,
        };
      }
      return {
        mode: "remote",
        path: ":memory:",
        url: envUrl,
        source: "env",
        explicit: false,
      };
    }
  }

  return {
    mode: "none",
    path: ":memory:",
    source: "none",
    explicit: false,
  };
}

function fileSourceFromFlags(
  flags: ParsedFlags,
  options: { readonly allowLegacyFormat?: boolean } = {},
): {
  readonly descriptor: SourceDescriptor;
  readonly defaultTable: string;
  readonly label: string;
  readonly fileFormat?: string;
} {
  const rawFile = strFlag(flags, "file");
  if (!rawFile) fail("E-TYPE", "--file requires a path.");
  const absPath = resolve(rawFile);
  const sqliteTable = strFlag(flags, "sqlite-table");
  const explicitFileFormat = strFlag(flags, "file-format");
  const legacyFormat = options.allowLegacyFormat !== false ? strFlag(flags, "format") : undefined;
  if (explicitFileFormat !== undefined && legacyFormat !== undefined) {
    fail("E-TYPE", "Cannot combine --file-format and --format for the same input source.");
  }
  const format = explicitFileFormat ?? legacyFormat;
  const compression = strFlag(flags, "compression");
  const descriptor = sqliteTable
    ? sqliteExpr(absPath, sqliteTable)
    : fileExpr(absPath, {
        ...(format ? { format } : {}),
        ...(compression ? { compression } : {}),
      });
  const base = basename(absPath).replace(/(\.(gz|gzip|zst|zstd|bz2|xz|lz4|br))?(\.[^.]+)?$/i, "");
  const clean = (sqliteTable ?? base).replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "data";
  const defaultTable = /^[A-Za-z_]/.test(clean) ? clean : `t_${clean}`;
  return {
    descriptor,
    defaultTable,
    label: sqliteTable ? `${basename(absPath)}:${sqliteTable}` : basename(absPath),
    ...(format !== undefined ? { fileFormat: format } : {}),
  };
}

function defaultTypesPath(outPath: string): string {
  return /\.json$/i.test(outPath) ? outPath.replace(/\.json$/i, ".d.ts") : `${outPath}.d.ts`;
}

function defaultTableFromSourceUrl(rawUrl: string): string {
  const pathPart = rawUrl.split(/[?#]/, 1)[0] ?? rawUrl;
  const lastSeg = pathPart.split("/").filter(Boolean).at(-1) ?? "remote_source";
  const stem = lastSeg.replace(/(\.(gz|gzip|zst|zstd|bz2|xz|lz4|br))?(\.[^.]+)?$/i, "");
  const clean = stem.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "remote_source";
  return /^[A-Za-z_]/.test(clean) ? clean : `t_${clean}`;
}

function remoteSourceFromFlags(flags: ParsedFlags): {
  readonly descriptor: SourceDescriptor;
  readonly defaultTable: string;
  readonly label: string;
  readonly flagName: string;
} | undefined {
  const candidates = [
    ["s3", strFlag(flags, "s3")],
    ["r2", strFlag(flags, "r2")],
    ["gcs", strFlag(flags, "gcs")],
    ["iceberg", strFlag(flags, "iceberg")],
    ["delta-lake", strFlag(flags, "delta-lake")],
    ["source-url", strFlag(flags, "source-url")],
  ] as const;
  const present = candidates.filter(([, val]) => val !== undefined);
  if (present.length === 0) return undefined;
  if (present.length > 1) {
    fail("E-TYPE", `Cannot combine multiple remote source flags: ${present.map(([k]) => `--${k}`).join(", ")}.`);
  }
  const [flagName, rawVal] = present[0]!;
  const target = rawVal!;
  const explicitFileFormat = strFlag(flags, "file-format");
  const legacyFormat = strFlag(flags, "format");
  if (explicitFileFormat !== undefined && legacyFormat !== undefined) {
    fail("E-TYPE", "Cannot combine --file-format and --format for the same input source.");
  }
  const format = explicitFileFormat ?? legacyFormat;
  const compression = strFlag(flags, "compression");
  const namedCollection = strFlag(flags, "named-collection");
  const nosign = flags["nosign"] === true;
  if (namedCollection && nosign) {
    fail("E-TYPE", "Cannot combine --named-collection with --nosign.");
  }
  const authOpts = namedCollection ? { namedCollection } : nosign ? { nosign: true } : {};
  let descriptor: SourceDescriptor;
  switch (flagName) {
    case "s3":
      descriptor = s3Expr({
        url: target,
        ...(format ? { format } : {}),
        ...(compression ? { compression } : {}),
        ...authOpts,
      });
      break;
    case "r2": {
      const m = /^r2:\/\/([^/]+)\/([^/]+)\/(.+)$/.exec(target);
      descriptor = m
        ? r2Expr({
            accountId: m[1]!,
            bucket: m[2]!,
            key: m[3]!,
            ...(format ? { format } : {}),
            ...(compression ? { compression } : {}),
            ...authOpts,
          })
        : s3Expr({
            url: target,
            ...(format ? { format } : {}),
            ...(compression ? { compression } : {}),
            ...authOpts,
          });
      break;
    }
    case "gcs": {
      const gcsUrl = target.startsWith("gs://")
        ? `https://storage.googleapis.com/${target.slice("gs://".length).replace(/^\/+/, "")}`
        : target;
      descriptor = s3Expr({
        url: gcsUrl,
        ...(format ? { format } : {}),
        ...(compression ? { compression } : {}),
        ...authOpts,
      });
      break;
    }
    case "iceberg":
      descriptor = icebergExpr({
        url: target,
        ...(format ? { format } : {}),
        ...authOpts,
      });
      break;
    case "delta-lake":
      descriptor = deltaLakeExpr({
        url: target,
        ...authOpts,
      });
      break;
    case "source-url":
      descriptor = urlExpr(target, {
        ...(format ? { format } : {}),
        ...(compression ? { compression } : {}),
      });
      break;
  }
  return {
    descriptor,
    defaultTable: defaultTableFromSourceUrl(target),
    label: `${flagName}:${target}`,
    flagName,
  };
}

function isChdbUnavailable(err: unknown): boolean {
  return (
    err instanceof ChdfError &&
    err.code === "E-CAPABILITY" &&
    /optional peer dependency "chdb"|native bindings/i.test(err.message)
  );
}

/**
 * Pure-TS local file schema inference fallback when optional native `chdb` is not installed
 * (decision 0232). Supports uncompressed CSV, TSV, JSON/NDJSON/JSONL, and Arrow IPC files/streams.
 * Throws `E-CAPABILITY` with an actionable hint for Parquet or compressed files.
 */
function loadLocalFileTable(
  filePath: string,
  options: { readonly format?: string; readonly compression?: string } = {},
): { readonly table: Table; readonly fmt?: string } {
  const absPath = resolve(filePath);
  const detected = detectFileFormat(absPath);
  const comp = options.compression?.toLowerCase() ?? detected.compression;
  const fmt = options.format ?? detected.format;
  const lowerExt = absPath.toLowerCase();

  if (comp && comp !== "none") {
    fail("E-CAPABILITY", `Reading compressed file ${basename(absPath)} (${comp}) without chdb is not supported.`, {
      suggestion: "Install optional peer dependency chdb (`npm install chdb`) or pass `--url <url>` to inspect via a ClickHouse server.",
    });
  }
  if (fmt === "Parquet" || fmt === "ParquetMetadata" || lowerExt.endsWith(".parquet") || lowerExt.endsWith(".pqt")) {
    fail("E-CAPABILITY", `Parquet schema inspection for ${basename(absPath)} requires optional peer dependency "chdb" or a ClickHouse server.`, {
      suggestion: "Install chdb (`npm install chdb`) or pass `--url <clickhouse-url>` to run DESCRIBE.",
    });
  }

  let table: Table;
  if (fmt === "Arrow" || fmt === "ArrowStream" || /\.(arrow|ipc|feather|arrows)$/i.test(lowerExt)) {
    table = fromArrow(readFileSync(absPath));
  } else if (fmt === "CSV" || fmt === "CSVWithNames" || lowerExt.endsWith(".csv")) {
    table = fromCsv(readFileSync(absPath, "utf8"), { header: fmt !== "CSV" });
  } else if (fmt === "TabSeparated" || fmt === "TabSeparatedWithNames" || /\.(tsv|tab)$/i.test(lowerExt)) {
    table = fromTsv(readFileSync(absPath, "utf8"), { header: fmt !== "TabSeparated" });
  } else if (lowerExt.endsWith(".json") && !options.format) {
    const rawText = readFileSync(absPath, "utf8");
    try {
      table = fromJson(rawText);
    } catch (err) {
      if (err instanceof ChdfError && err.code === "E-TYPE" && /JSON array/.test(err.message)) {
        table = fromNdjson(rawText);
      } else {
        throw err;
      }
    }
  } else if (fmt === "JSONEachRow" || fmt === "NDJSON" || /\.(jsonl|ndjson)$/i.test(lowerExt)) {
    table = fromNdjson(readFileSync(absPath, "utf8"));
  } else {
    fail("E-CAPABILITY", `Pure-TS schema inference does not support ${basename(absPath)} (${fmt ?? "unknown format"}).`, {
      suggestion: "Install optional peer dependency chdb (`npm install chdb`) or pass `--url <clickhouse-url>` (supported offline: CSV, TSV, JSON, JSONL/NDJSON, Arrow).",
    });
  }
  return { table, ...(fmt !== undefined ? { fmt } : {}) };
}

export function snapshotFromLocalFile(
  filePath: string,
  options: {
    readonly database: string;
    readonly table: string;
    readonly format?: string;
    readonly compression?: string;
    readonly pulledAt: string;
    readonly overlay?: ReturnType<typeof parseOverlay>;
  },
): CatalogSnapshot {
  const { table, fmt } = loadLocalFileTable(filePath, options);

  const baseSnap = snapshotOf({
    serverVersion: "offline-file",
    pulledAt: options.pulledAt,
    tables: [
      {
        database: options.database,
        name: options.table,
        engine: `File(${fmt ?? "auto"})`,
        sorting_key: "",
        primary_key: "",
        partition_key: "",
        sampling_key: "",
        definition: "",
      },
    ],
    columns: table.columns.map((c, i) => ({
      database: options.database,
      table: options.table,
      name: c.name,
      ordinal: String(i + 1),
      type: c.typeText,
      default_kind: "",
      sorting: "0",
      primary: "0",
      partition: "0",
      sampling: "0",
    })),
    ...(options.overlay?.annotations ? { annotations: options.overlay.annotations } : {}),
    ...(options.overlay?.semantics ? { semantics: options.overlay.semantics } : {}),
    stats: false,
  });
  return {
    ...baseSnap,
    catalogVersion: versionOf(baseSnap.tables),
  };
}

function writeFileIfChanged(targetPath: string, content: string): boolean {
  if (existsSync(targetPath)) {
    try {
      if (readFileSync(targetPath, "utf8") === content) return false;
    } catch {
      // Proceed to rewrite if unreadable as UTF-8.
    }
  }
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, content, "utf8");
  return true;
}

function tryReadExistingSnapshot(path: string): CatalogSnapshot | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { tables?: unknown }).tables)) {
      return parsed as CatalogSnapshot;
    }
  } catch {
    // Ignore malformed existing snapshot when checking/preserving pulledAt.
  }
  return undefined;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function starterPlaySnapshot(pulledAt: string): CatalogSnapshot {
  const columns: Row[] = [
    { database: "default", table: "uk_price_paid", name: "price", ordinal: "1", type: "UInt32", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "date", ordinal: "2", type: "Date", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "postcode1", ordinal: "3", type: "LowCardinality(String)", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "postcode2", ordinal: "4", type: "LowCardinality(String)", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "type", ordinal: "5", type: "Enum8('other' = 0, 'terraced' = 1, 'semi-detached' = 2, 'detached' = 3, 'flat' = 4)", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "is_new", ordinal: "6", type: "UInt8", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "duration", ordinal: "7", type: "Enum8('unknown' = 0, 'freehold' = 1, 'leasehold' = 2)", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "addr1", ordinal: "8", type: "String", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "addr2", ordinal: "9", type: "String", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "street", ordinal: "10", type: "LowCardinality(String)", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "locality", ordinal: "11", type: "LowCardinality(String)", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "town", ordinal: "12", type: "LowCardinality(String)", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "district", ordinal: "13", type: "LowCardinality(String)", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
    { database: "default", table: "uk_price_paid", name: "county", ordinal: "14", type: "LowCardinality(String)", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
  ];
  return snapshotOf({
    serverVersion: "26.8.1",
    pulledAt,
    tables: [
      {
        database: "default",
        name: "uk_price_paid",
        engine: "MergeTree",
        sorting_key: "postcode1, postcode2, addr1, addr2",
        primary_key: "postcode1, postcode2, addr1, addr2",
        partition_key: "",
        sampling_key: "",
        definition: "",
      },
    ],
    columns,
    annotations: [{ database: "default", table: "uk_price_paid", roles: { eventTime: "date" } }],
    stats: false,
  });
}

const STARTER_TSCONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      types: ["node"],
      strict: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      plugins: [
        {
          name: "@chdf/chdf/ts-plugin",
          inlayHints: false,
        },
      ],
    },
    include: ["./chdf.example.ts", "./catalog.ts"],
  },
  null,
  2,
)}\n`;

function buildStarterExampleTs(options: {
  readonly url: string;
  readonly isPlay: boolean;
  readonly snapshot: CatalogSnapshot;
  readonly user?: string;
}): string {
  const { url, isPlay, snapshot, user } = options;
  const authLine = isPlay
    ? `    auth: { basic: { user: "play", password: "" } },`
    : user
      ? `    auth: { basic: { user: ${JSON.stringify(user)}, password: process.env["CHDF_PASSWORD"] ?? "" } },`
      : `    // auth: { basic: { user: process.env["CHDF_USER"] ?? "default", password: process.env["CHDF_PASSWORD"] ?? "" } },`;

  const hasUkPricePaid = snapshot.tables.some((tb) => tb.database === "default" && tb.table === "uk_price_paid");
  if (hasUkPricePaid) {
    return [
      `import { resolve } from "node:path";`,
      `import { pathToFileURL } from "node:url";`,
      `import { count, desc } from "@chdf/chdf";`,
      `import { connectCatalog, db } from "./catalog.ts";`,
      ``,
      `export const topTowns = db.default.uk_price_paid`,
      `  .filter((r) => [r.date.ge("2024-01-01"), r.type.eq("detached")])`,
      `  .groupBy("town")`,
      `  .agg((r) => ({`,
      `    sales: count(),`,
      `    medianPrice: r.price.quantile(0.5),`,
      `  }))`,
      `  .sortBy(desc("sales"))`,
      `  .limit(10);`,
      ``,
      `if (process.argv[1] && (process.platform === "win32" ? import.meta.url.toLowerCase() === pathToFileURL(resolve(process.argv[1])).href.toLowerCase() : import.meta.url === pathToFileURL(resolve(process.argv[1])).href)) {`,
      `  // Pure offline SQL preview (zero I/O):`,
      `  console.log(topTowns.sql().format());`,
      ``,
      `  const ch = await connectCatalog({`,
      `    url: ${JSON.stringify(url)},`,
      authLine,
      `  });`,
      `  try {`,
      `    const table = await ch.attach(topTowns).collect();`,
      `    table.show();`,
      `  } finally {`,
      `    await ch.disconnect();`,
      `  }`,
      `}`,
      ``,
    ].join("\n");
  }

  const first = snapshot.tables[0];
  const dbProp = first?.database ?? "default";
  const tableProp = first?.table ?? "table";
  return [
    `import { resolve } from "node:path";`,
    `import { pathToFileURL } from "node:url";`,
    `import { connectCatalog, db } from "./catalog.ts";`,
    ``,
    `export const sampleRows = db[${JSON.stringify(dbProp)}][${JSON.stringify(tableProp)}]`,
    `  .limit(10);`,
    ``,
    `if (process.argv[1] && (process.platform === "win32" ? import.meta.url.toLowerCase() === pathToFileURL(resolve(process.argv[1])).href.toLowerCase() : import.meta.url === pathToFileURL(resolve(process.argv[1])).href)) {`,
    `  // Pure offline SQL preview (zero I/O):`,
    `  console.log(sampleRows.sql().format());`,
    ``,
    `  const ch = await connectCatalog({`,
    `    url: ${JSON.stringify(url)},`,
    authLine,
    `  });`,
    `  try {`,
    `    const table = await ch.attach(sampleRows).collect();`,
    `    table.show();`,
    `  } finally {`,
    `    await ch.disconnect();`,
    `  }`,
    `}`,
    ``,
  ].join("\n");
}

async function pullServerSnapshot(options: {
  readonly flags: ParsedFlags;
  readonly multiFlags: MultiFlags;
  readonly url?: string;
  readonly local: boolean;
  readonly chdbPath?: string;
  readonly auth?: Auth;
}): Promise<{ readonly snapshot: CatalogSnapshot; readonly warnings: readonly string[] }> {
  const { flags, multiFlags, url, local, chdbPath, auth } = options;
  const profile = flags["profile"] === true;
  let profileRows: number | undefined;
  if (flags["profile-rows"] !== undefined) {
    if (!profile) fail("E-TYPE", "chdf pull --profile-rows requires --profile.");
    const rawRows = strFlag(flags, "profile-rows");
    const parsedRows = rawRows && /^[1-9]\d*$/.test(rawRows) ? Number(rawRows) : NaN;
    if (!Number.isSafeInteger(parsedRows) || parsedRows <= 0) {
      fail("E-TYPE", "chdf pull --profile-rows must be a positive integer.");
    }
    profileRows = parsedRows;
  }
  if (flags["overlay"] === true) fail("E-TYPE", "chdf pull --overlay requires a file path.");
  const overlayPath = strFlag(flags, "overlay");
  const overlay = overlayPath ? parseOverlay(readFileSync(resolve(overlayPath), "utf8")) : undefined;
  if (flags["table"] === true) fail("E-TYPE", "chdf pull --table requires a table name or pattern.");
  if (flags["exclude"] === true) fail("E-TYPE", "chdf pull --exclude requires a table name or pattern.");
  const includePatterns = multiStrFlag(multiFlags, "table").flatMap((raw) => parseTablePatterns(raw, "--table"));
  const excludePatterns = multiStrFlag(multiFlags, "exclude").flatMap((raw) => parseTablePatterns(raw, "--exclude"));
  const tableFilter: TableFilter | undefined =
    includePatterns.length > 0 || excludePatterns.length > 0
      ? { include: includePatterns, exclude: excludePatterns }
      : undefined;

  const transport = local
    ? createChdbTransport({ path: chdbPath ?? ":memory:" })
    : createDirectTransport({ url: url!, ...(auth ? { auth } : {}) });
  try {
    const warnings: string[] = [];
    const isDenied = (err: unknown): boolean =>
      err instanceof ChdfError && err.code === "E-SERVER" && (err.server?.code === 497 || /ACCESS_DENIED|Not enough privileges/i.test(err.message));
    let serverVersion: string;
    let capabilities: Capabilities;
    try {
      capabilities = (await transport.probe()).capabilities;
      serverVersion = capabilities.serverVersion;
    } catch (err) {
      if (!isDenied(err)) throw err;
      warnings.push("Warning: could not read server settings (ACCESS_DENIED 497); fell back to SELECT version().");
      const vRows = await queryTextRows(transport, "SELECT version() AS v");
      serverVersion = vRows[0]?.["v"] ?? "unknown";
      const baseCaps = defaultCapabilities({
        serverVersion,
        codec: "row_binary",
        headersReadable: false,
        framedResponses: false,
        exceptionTag: false,
        serverQueryCache: false,
      });
      capabilities = Object.freeze({
        ...baseCaps,
        overflow: Object.freeze(
          baseCaps.overflow.map((o) => Object.freeze({ ...o, value: "unknown", limit: null, changeable: false, canTruncate: true })),
        ),
      });
    }
    let databases = dbListFromFlags(multiFlags) ?? envDatabaseList() ?? [];
    if (!databases.length) {
      const concreteDbs = [...new Set(includePatterns.flatMap((p) => (p.database && !p.database.includes("*") ? [p.database] : [])))];
      const wildcardDbs = [...new Set(includePatterns.flatMap((p) => (p.database && p.database.includes("*") ? [p.database] : [])))];
      const hasUnqualified = includePatterns.length === 0 || includePatterns.some((p) => p.database === undefined);
      const discovered = new Set<string>(concreteDbs);
      if (wildcardDbs.length) {
        const likeClauses = wildcardDbs.map((_, i) => `name LIKE {dbG${i}:String}`).join(" OR ");
        const dbParams = wildcardDbs.map((pat, i) => ({ name: `dbG${i}`, type: "String", value: globToLikePattern(pat) }));
        const foundDbs = await queryTextRows(transport, `SELECT name FROM system.databases WHERE ${likeClauses} ORDER BY name`, dbParams);
        for (const row of foundDbs) if (row["name"]) discovered.add(row["name"]);
      }
      if (hasUnqualified || !discovered.size) {
        const cur = await queryTextRows(transport, "SELECT currentDatabase() AS db");
        discovered.add(cur[0]?.["db"] ?? "default");
      }
      databases = [...discovered];
    }
    const optionalRows = async (sqlText: string, label: string): Promise<readonly Row[] | undefined> => {
      try {
        return await queryTextRows(transport, sqlText);
      } catch (err) {
        if (!isDenied(err)) throw err;
        warnings.push(`Warning: could not read ${label} (ACCESS_DENIED 497); omitted from snapshot.`);
        return undefined;
      }
    };
    const pullFunctions = async (): Promise<readonly Row[] | undefined> => {
      const label = "system.functions (fn.*/aggFn.* calls will not compile against this snapshot)";
      try {
        return await queryTextRows(transport, FUNCTIONS_WITH_SIGNATURE_SQL);
      } catch (err) {
        if (isDenied(err)) {
          warnings.push(`Warning: could not read ${label} (ACCESS_DENIED 497); omitted from snapshot.`);
          return undefined;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (/\b47\b|UNKNOWN_IDENTIFIER|Unknown expression identifier.*signature/i.test(msg)) {
          return optionalRows(STATEMENTS.functions, label);
        }
        throw err;
      }
    };
    const pullQueries = buildPullQueries(databases, tableFilter);
    const [rawTables, rawColumns, functions, combinators] = await Promise.all([
      queryTextRows(transport, pullQueries.tables.sql, pullQueries.tables.params),
      queryTextRows(transport, pullQueries.columns.sql, pullQueries.columns.params),
      pullFunctions(),
      optionalRows(STATEMENTS.combinators, "system.aggregate_function_combinators"),
    ]);
    const matchesFilter = tableFilter ? compileTableFilter(tableFilter) : undefined;
    const columns = matchesFilter ? rawColumns.filter((col) => matchesFilter(col["database"] ?? "", col["table"] ?? "")) : rawColumns;
    const includedTables = matchesFilter ? rawTables.filter((row) => matchesFilter(row["database"] ?? "", row["name"] ?? "")) : rawTables;
    const includedKeys = matchesFilter ? new Set(includedTables.map((row) => `${row["database"] ?? ""}\0${row["name"] ?? ""}`)) : undefined;
    // Keep unselected MaterializedView definitions for RMV target cross-linking; snapshotOf drops any non-Dictionary table with zero columns.
    const tables = matchesFilter
      ? rawTables.filter((row) => includedKeys!.has(`${row["database"] ?? ""}\0${row["name"] ?? ""}`) || row["engine"] === "MaterializedView")
      : rawTables;
    const withheld = includedTables.filter((row) => row["engine"] !== "Dictionary" && !row["definition"]).length;
    if (withheld > 0) {
      warnings.push(`Note: server withheld CREATE TABLE definitions for ${withheld} table(s); constraints were not read for those tables.`);
    }
    const filteredAnnotations = matchesFilter && overlay?.annotations
      ? overlay.annotations.filter((entry) => matchesFilter(entry.database, entry.table))
      : overlay?.annotations;
    const filteredSemantics = matchesFilter && overlay?.semantics
      ? overlay.semantics.filter((entry) => matchesFilter(entry.database, entry.table))
      : overlay?.semantics;
    const pulledAt = strFlag(flags, "now") ?? new Date().toISOString().replace(/\.\d+Z$/, "Z");
    let snapshot = snapshotOf({
      serverVersion,
      pulledAt,
      tables,
      columns,
      ...(functions ? { functions, ...(combinators ? { combinators } : {}) } : {}),
      ...(filteredAnnotations ? { annotations: filteredAnnotations } : {}),
      ...(filteredSemantics ? { semantics: filteredSemantics } : {}),
      stats: flags["no-stats"] !== true,
    });
    if (profile && snapshot.tables.length > 0) {
      const baseConn = buildConnection(snapshot, capabilities, transport, {
        now: () => pulledAt,
        endpoint: url ?? "chdb://memory",
        ...(auth ? { auth } : {}),
        ...(profileRows !== undefined ? { budget: { discoveryRows: profileRows } } : {}),
      });
      try {
        const obsByIndex: (readonly Observations[])[] = Array.from({ length: snapshot.tables.length }, () => []);
        const warningByIndex: (string | undefined)[] = new Array(snapshot.tables.length);
        const PROFILE_CONCURRENCY = 4;
        let nextIdx = 0;
        const workers = Array.from({ length: Math.min(PROFILE_CONCURRENCY, snapshot.tables.length) }, async () => {
          while (nextIdx < snapshot.tables.length) {
            const i = nextIdx++;
            const tb = snapshot.tables[i]!;
            try {
              const nextConn = await baseConn.observe([{ database: tb.database, table: tb.table }]);
              obsByIndex[i] = connectionSnapshot(nextConn)?.observations ?? [];
            } catch (err) {
              if (!isDenied(err)) throw err;
              warningByIndex[i] = `Warning: could not profile ${tb.database}.${tb.table} (ACCESS_DENIED 497); omitted from observations.`;
            }
          }
        });
        await Promise.all(workers);
        for (const w of warningByIndex) if (w) warnings.push(w);
        const mergedObs = obsByIndex.flat();
        if (mergedObs.length > 0) {
          snapshot = { ...snapshot, observations: mergedObs };
        }
      } finally {
        await baseConn.disconnect();
      }
    }
    return { snapshot, warnings };
  } finally {
    if ("close" in transport && typeof transport.close === "function") await transport.close();
  }
}

const SUBCOMMAND_USAGE: Readonly<Record<string, string>> = {
  init: [
    "Usage: chdf init [--dir <path>] [--url <url>] [--pull] [--type-name <name>] [--skills [--agent claude|cursor|codex|all]] [--force] [--dry-run] [--json]",
    "",
    "Scaffold a starter chdf project (`catalog.ts` via `moduleOf()`, `chdf.example.ts`,",
    "and `tsconfig.json` when absent, configured with `@chdf/chdf/ts-plugin`). Offline",
    "and non-destructive by default; refuses to overwrite existing files unless `--force`.",
    "Pass `--skills` to emit portable `SKILL.md` packs for Claude Code, Cursor, and/or Codex.",
    "",
    "Examples:",
    "  chdf init",
    "  chdf init --dir ./analytics --url https://play.clickhouse.com",
    "  chdf init --url https://play.clickhouse.com --user play --pull",
    "  chdf init --skills --agent claude --dir .",
    "  chdf init --dry-run --json",
  ].join("\n"),
  eval: [
    "Usage: chdf eval <suite.json|suite.ts> [--snapshot <catalog.json>] [--model <module>] [--require-causal] [--allow-functions <f1,f2>] [--json]",
    "",
    "Evaluate a Verified Query Repository (VQR) or golden eval suite offline against an",
    "optional catalog snapshot and semantic model. Verifies canonical safe-IR / request",
    "compilation, pinned `planHash` equality, and `checkCausal()` invariants. Exits `1`",
    "if any query fails.",
    "",
    "Examples:",
    "  chdf eval ./vqr.json --snapshot ./catalog.json --model ./model.ts",
    "  chdf eval ./eval/queries.ts --require-causal --json",
  ].join("\n"),
  pull: [
    "Usage: chdf pull (--url <url> | --local [--path <dir>] | --ddl <schema.sql> | --file <path> | --iceberg-rest <url> [--warehouse <w>] [--token <t> | --env <VAR>] [--namespace <ns>] [--prefix <p>] | --s3 <url> | --r2 <url|r2://...> | --gcs <url|gs://...> | --iceberg <url> | --delta-lake <url> | --source-url <url>) [--file-format <fmt>] [--compression <c>] [--sqlite-table <t>] [--named-collection <name> | --nosign] [--db <d1,d2>] [--table <pat1,pat2>] [--exclude <pat1,pat2>] [--overlay <overlay.json>] [--profile] [--profile-rows <n>] [--out <catalog.json>] [--types <catalog.d.ts> | --no-types | --types-dir <dir>] [--module <catalog.ts>] [--type-name <name>] [--contracts <pkg>] [--now <iso>] [--no-stats] [--no-docs] [--merge] [--watch [ms]] [--check] [--json]",
    "",
    "Pull table schemas, domains, constraints, dictionaries, parameterized views, and optional",
    "bounded column observations into a `CatalogSnapshot` (`catalog.json`) and static `.d.ts`",
    "declarations (`<out-stem>.d.ts` emitted by default; pass `--no-types` to disable).",
    "Pass `--module <catalog.ts>` for a single self-contained module exporting `snapshot`, `db`,",
    "types, and `connectCatalog()`. Pass `--merge` to merge into an existing snapshot, `--watch [ms]`",
    "to poll for changes, `--ddl <schema.sql>` to parse ClickHouse DDL offline, or `--check` for CI drift.",
    "Unchanged pulls preserve `pulledAt` when `--now` is omitted so git diffs stay clean.",
    "For `--file`, CSV/TSV/JSON/JSONL/Arrow fall back to pure-TS inference when `chdb` is absent.",
    "",
    "Examples:",
    "  chdf pull --url https://play.clickhouse.com --user play --out catalog.json",
    "  chdf pull --ddl ./schema.sql --module ./src/catalog.ts",
    "  chdf pull --local --db analytics --merge --out catalog.json --types-dir ./types",
    "  chdf pull --s3 s3://my-bucket/events/*.parquet --nosign --url http://127.0.0.1:8123",
    "  chdf pull --file ./trades.csv --out catalog.json",
  ].join("\n"),
  diff: [
    "Usage: chdf diff <a.json> <b.json> [--fail-on-diff] [--json]",
    "",
    "Compare two `CatalogSnapshot` JSON files for `catalogVersion`, added/removed tables,",
    "added/removed/changed columns, domain drift, dictionary drift, and view/RMV changes.",
    "Exits `1` on breaking changes (or any diff when `--fail-on-diff` is passed).",
    "",
    "Examples:",
    "  chdf diff ./catalog.prev.json ./catalog.json",
    "  chdf diff ./catalog.prev.json ./catalog.json --fail-on-diff --json",
  ].join("\n"),
  seal: [
    "Usage: chdf seal <module> --target <t1,t2,...> [--snapshot <catalog.json>] [--out <dir>] [--types <sealed.d.ts>] [--type-name <name>] [--contracts <pkg>] [--no-docs] [--format <row_binary|arrow|negotiated>] [--static-data <data.json>] [--static-format <json|arrow>] [--url <url> | --local [--path <dir>]] [--view-db <db>] [--view-definer <role>] [--reader-role <role>] [--mv-db <db>] [--server-param <name,...>] [--now <iso>] [--strip-governance] [--sign-key-env <VAR> | --sign-ed25519-env <VAR>] [--sign-algorithm <hmac-sha256|ed25519>] [--sign-key-id <id>] [--prune <deployed.json>] [--allow-raw] [--allow-unsafe-static-keys] [--public-origin] [--acknowledge-count-disclosure] [--require-causal] [--no-assumptions] [--fail-on-advisory] [--json]",
    "",
    "Freeze exported query frames into a content-addressed `manifest.json` (plus optional",
    "typed `.d.ts` manifest contracts via `--types`, detached HMAC/Ed25519 signature",
    "`manifest.sig`, static bundles via `--target static`, and multi-target server execution artifacts without clobbering `manifest.json`).",
    "",
    "Examples:",
    "  chdf seal ./queries.ts --target endpoints --snapshot ./catalog.json --out ./sealed --types ./sealed/queries.d.ts",
    "  chdf seal ./queries.ts --target static --static-data ./data.json --out ./dist-static",
    "  chdf seal ./queries.ts --target endpoints,mv --snapshot ./catalog.json --mv-db chdf_mv --out ./sealed",
    "  chdf seal ./queries.ts --target endpoints --sign-ed25519-env CHDF_ED25519_KEY --sign-key-id k1 --out ./sealed --json",
  ].join("\n"),
  check: [
    "Usage: chdf check <module> [--snapshot <catalog.json>] [--now <iso>] [--require-causal] [--no-assumptions] [--fail-on-advisory] [--json]",
    "",
    "Compile and audit every exported query offline, reporting plan hashes, unbound",
    "parameters, causality checks, assumptions, and compiler advisories.",
    "",
    "Examples:",
    "  chdf check ./queries.ts --snapshot ./catalog.json",
    "  chdf check ./queries.ts --require-causal --fail-on-advisory --json",
  ].join("\n"),
  doctor: [
    "Usage: chdf doctor (--url <url> | --local [--path <dir>]) [--json]",
    "",
    "Probe a ClickHouse server (or embedded chDB) and report version, time zone,",
    "negotiated codec, overflow behavior, and session settings.",
    "",
    "Examples:",
    "  chdf doctor --url http://127.0.0.1:8123",
    "  chdf doctor --local --json",
  ].join("\n"),
  info: [
    "Usage: chdf info [--snapshot <catalog.json> | --url <url> | --local [--path <dir>] | --file <path> [--file-format <fmt>]] [--db <d1,d2>] [--table <db.table>] [--json]",
    "",
    "Inspect databases, tables, columns, inferred roles, and declared domains from a",
    "snapshot (auto-discovers ./catalog.json or CHDF_SNAPSHOT), live server, local chDB, or local data file.",
    "",
    "Examples:",
    "  chdf info",
    "  chdf info --snapshot ./catalog.json --table default.uk_price_paid --json",
  ].join("\n"),
  describe: [
    "Usage: chdf describe (--url <url> | --local [--path <dir>] | --file <path> [--file-format <fmt>]) [--table <db.table>] [--snapshot <catalog.json>] [--db <d1,d2>] [--columns <c1,c2>] [--top <n>] [--exact] [--scan <bounded|full>] [--window <dur>] [--json]",
    "",
    "Profile columns with bounded row sampling or a time window (nulls, distincts,",
    "min/max, and top observed values).",
    "",
    "Examples:",
    "  chdf describe --url https://play.clickhouse.com --user play --table default.uk_price_paid --columns type,town",
    "  chdf describe --file ./trades.parquet --json",
  ].join("\n"),
  head: [
    "Usage: chdf head (--url <url> | --local [--path <dir>] | --file <path> [--file-format <fmt>]) [--table <db.table>] [--snapshot <catalog.json>] [--db <d1,d2>] [--columns <c1,c2>] [--limit <n>] [--max-width <n>] [--json | --csv | --ndjson]",
    "",
    "Preview sample rows from a ClickHouse table, local chDB, or local Parquet/CSV/JSON file.",
    "",
    "Examples:",
    "  chdf head --file ./trades.parquet --limit 10",
    "  chdf head --url https://play.clickhouse.com --user play --table default.uk_price_paid --limit 5 --json",
  ].join("\n"),
  run: [
    "Usage: chdf run <module> [export] [--export <name>] [--url <url> | --local [--path <dir>] | --file <path> [--file-format <fmt>]] [--snapshot <catalog.json>] [--param <k=v> ...] [--now <iso>] [--sql | --dry-run] [--limit <n>] [--max-width <n>] [--json | --csv | --ndjson | --arrow | --format <table|json|ndjson|csv|tsv|markdown|arrow>]",
    "",
    "Execute (or inspect with `--sql` / `--dry-run`) an exported `Frame`, `LocalFrame`,",
    "or `Table` from a TypeScript or JavaScript module. `--arrow` / `--format arrow` writes",
    "raw binary ArrowStream bytes directly to stdout with no banner or trailing newline.",
    "Use `--file-format <fmt>` to override ClickHouse's input format for `--file`.",
    "",
    "Examples:",
    "  chdf run ./chdf.example.ts topTowns --sql",
    "  chdf run ./chdf.example.ts topTowns --url https://play.clickhouse.com --user play --limit 5",
    "  chdf run ./queries.ts filtered --param minPrice=100 --json",
    "  chdf run ./queries.ts filtered --local --arrow > data.arrows",
  ].join("\n"),
  explain: [
    "Usage: chdf explain <module> [export] [--export <name>] [--mode <plan|pipeline|ast|syntax|estimate>] [--indexes] [--url <url> | --local [--path <dir>] | --file <path> [--file-format <fmt>]] [--snapshot <catalog.json>] [--param <k=v> ...] [--now <iso>] [--json]",
    "",
    "Compile an exported `Frame` query and run ClickHouse `EXPLAIN PLAN` / `PIPELINE` /",
    "`AST` / `SYNTAX` / `ESTIMATE` against a live server or embedded chDB.",
    "",
    "Examples:",
    "  chdf explain ./queries.ts topTowns --local --mode plan --indexes",
    "  chdf explain ./queries.ts topTowns --url http://127.0.0.1:8123 --mode estimate --json",
  ].join("\n"),
  top: [
    "Usage: chdf top (--url <url> | --local [--path <dir>]) [--sealed] [--window 1h] [--limit 20] [--by hash|chdf|user] [--chdf-only] [--table <db.table>] [--max-width <n>] [--json]",
    "",
    "Summarize the heaviest ClickHouse queries from `system.query_log` by duration,",
    "bytes read, and query frequency via `@chdf/chdf/packs/ops`. Pass `--sealed` to",
    "aggregate sealed gateway traffic (`JSONExtractString(log_comment, 'chdf') = 'sealed'`)",
    "per `(queryId, hash)` with RPS, p50/p95/p99 latency, rows/bytes read, and errors.",
    "",
    "Examples:",
    "  chdf top --url http://127.0.0.1:8123 --window 1h --limit 10",
    "  chdf top --url http://127.0.0.1:8123 --sealed --window 1h --json",
    "  chdf top --url http://127.0.0.1:8123 --chdf-only --by chdf --json",
  ].join("\n"),
  dev: [
    "Usage: chdf dev [--port 8124] [--host 127.0.0.1] [--local [--path <dir>] | --url <remote>] [--ddl <schema.sql>] [--seed <catalog.json|schema.sql>] [--queries <queries.ts>] [--snapshot <catalog.json>] [--mcp] [--no-watch] [--guard]",
    "",
    "Run a local watch loop and localhost HTTP proxy backed by embedded `connectLocal()`",
    "(with `--local`, `--path`, or when `--url` and `CHDF_URL` are omitted) or a remote",
    "ClickHouse server (`--url` or `CHDF_URL`). Applies DDL and seed schemas when modified,",
    "hot-reloads sealed `/q/*` endpoints, serves `/health` and `/__chdf/status`,",
    "optionally mounts `/mcp`, and checks MV latency guards with `--guard`.",
    "",
    "Examples:",
    "  chdf dev --local --ddl ./schema.sql --queries ./queries.ts --guard",
    "  chdf dev --url http://127.0.0.1:8123 --queries ./queries.ts --mcp --port 8124",
  ].join("\n"),
  audit: [
    "Usage: chdf audit (--url <url> | --local [--path <dir>]) [--database <db>] [--warn-parts 300] [--limit 20] [--max-width <n>] [--json]",
    "",
    "Inspect active MergeTree part counts (`system.parts`) and stuck mutations",
    "(`system.mutations`) for operational health warnings.",
    "",
    "Examples:",
    "  chdf audit --url http://127.0.0.1:8123 --warn-parts 200",
    "  chdf audit --url http://127.0.0.1:8123 --database default --json",
  ].join("\n"),
  guide: [
    "Usage: chdf guide [name] [--search <query>] [--json]",
    "",
    "Print the offline DSL guide, explain a function or pack helper (`qf.*`, `ops.*`,",
    "etc.), or search functions by plain-English keyword.",
    "",
    "Examples:",
    "  chdf guide wavg",
    "  chdf guide ops.partHealth",
    "  chdf guide --search \"rolling quantile\" --json",
  ].join("\n"),
  query: [
    "Usage: chdf query <expr|module> [export] [--file <path> [--file-format <fmt>] | --url <url> | --local [--path <dir>]] [--catalog <catalog.json> | --snapshot <catalog.json>] [--format <table|markdown|csv|tsv|json|ndjson|arrow|sql>] [--param <k=v> ...] [--limit <n>] [--max-width <n>] [--now <iso>]",
    "",
    "Evaluate a chdf JavaScript expression (or module export) against a local file,",
    "catalog snapshot, embedded chDB, or ClickHouse server. Preloads `t`, `col`, `cols`,",
    "`lit`, `param`, `geo`, `law`, `dictGet`, `subquery`, `externalTable`, `fromRows`,",
    "`fromCsv`, `toLocal`, `formatSql`, core builders, plus `db`, `conn`, `table`, and `df`.",
    "",
    "Examples:",
    "  chdf query --file data.csv \"df.filter(col('price').gt(10))\" --format markdown",
    "  chdf query --file trades.parquet \"df.limit(5)\" --format json",
    "  chdf query --catalog catalog.json \"db.chdf.runs.limit(5)\" --format sql",
    "  chdf query \"fromRows([{ a: 1 }, { a: 2 }])\" --format json",
  ].join("\n"),
  repl: [
    "Usage: chdf repl [--file <path> [--file-format <fmt>] | --url <url> | --local [--path <dir>]] [--catalog <catalog.json> | --snapshot <catalog.json>] [--db <d1,d2>]",
    "",
    "Start an interactive chdf REPL preloaded with `t`, `col`, `cols`, `lit`, `param`,",
    "`geo`, `law`, `dictGet`, `subquery`, `externalTable`, `fromRows`, `fromCsv`, `toLocal`,",
    "`formatSql`, core builders, and optional catalog/connection/file bindings (`cat`, `db`, `conn`, `table`, `df`).",
    "Supports `.help`, `.tables`, `.sql <expr>`, and `.exit`.",
  ].join("\n"),
  mcp: [
    "Usage: chdf mcp [--url <url> | --local [--path <dir>] | --file <path> [--file-format <fmt>]] [--snapshot <catalog.json>] [--db <d1,d2>] [--model <module>] [--manifest <manifest.json>] [--allow-safe-plans] [--max-scan-rows <n>] [--max-scan-bytes <n>] [--max-rows <n>] [--require-causal]",
    "",
    "Start a guardrailed Model Context Protocol (MCP) JSON-RPC 2.0 server over stdio.",
    "Exposes catalog discovery, bounded column profiling, guide search, semantic model",
    "queries, sealed query execution, and opt-in safe-mode IR plans (`--allow-safe-plans`).",
    "",
    "Examples:",
    "  npx @chdf/chdf mcp --url https://play.clickhouse.com --user play",
    "  npx @chdf/chdf mcp --local --file trades.parquet --max-scan-rows 1000000",
    "  npx @chdf/chdf mcp --url http://127.0.0.1:8123 --model ./model.ts --require-causal",
  ].join("\n"),
  migrate: [
    "Usage: chdf migrate --from <prev.json|url|ddl.sql> --to <next.json|url|ddl.sql> [--apply --url <ch-url> | --local [--path <dir>]] [--db <d1,d2>] [--allow-destructive] [--json]",
    "",
    "Generate deterministic, L8-quoted CREATE/ALTER TABLE migration SQL between two",
    "catalog snapshots, DDL files, or live ClickHouse servers. Destructive changes",
    "(DROP TABLE/COLUMN, narrowing MODIFY COLUMN) are blocked unless `--allow-destructive`",
    "is passed.",
    "",
    "Examples:",
    "  chdf migrate --from ./catalog.prev.json --to ./catalog.json",
    "  chdf migrate --from http://127.0.0.1:8123 --to ./schema.sql --apply --url http://127.0.0.1:8123",
    "  chdf migrate --from ./prev.json --to ./next.json --allow-destructive --json",
  ].join("\n"),
  seed: [
    "Usage: chdf seed --catalog <catalog.json|ddl.sql> [--url <ch-url> | --local [--path <dir>]] [--database <db>] [--dry-run] [--json]",
    "",
    "Create empty schema-identical databases and tables from a pulled `catalog.json` or",
    "DDL file. ClickHouse Cloud and cluster engines (`Shared*`, `Replicated*`, `Distributed`)",
    "are mapped automatically to local single-node equivalents.",
    "",
    "Examples:",
    "  chdf seed --catalog ./catalog.json --dry-run",
    "  chdf seed --catalog ./catalog.json --local --path ./dev.chdb",
    "  chdf seed --catalog ./catalog.json --url http://127.0.0.1:8123 --database local_twin",
  ].join("\n"),
  explore: [
    "Usage: chdf explore [--port 8125] [--host 127.0.0.1] [--url <url> | --local [--path <dir>] | --file <path> | --bundle <static-bundle.json> [--verify-key <secret> | --key-env <VAR> | --public-key <pem> | --public-key-file <path>] [--key-id <id>]] [--table <db.table>] [--snapshot <catalog.json>] [--ddl <schema.sql>] [--tab <explorer|metrics|code|ops>] [--title <text>] [--limit <n>]",
    "",
    "Launch a zero-CDN, CSP-safe Tufte-slate interactive explorer (Datasette facets,",
    "Rill KPI cards and inline SVG sparklines respecting Measure.kind, Code & Seal drawer,",
    "and Drizzle-Studio catalog/migrations tab).",
  ].join("\n"),
  studio: [
    "Usage: chdf studio [--port 8125] [--host 127.0.0.1] [--url <url> | --local [--path <dir>] | --file <path> | --bundle <static-bundle.json> [--verify-key <secret> | --key-env <VAR> | --public-key <pem> | --public-key-file <path>] [--key-id <id>]] [--table <db.table>] [--snapshot <catalog.json>] [--ddl <schema.sql>] [--tab <ops|explorer|metrics|code>] [--title <text>] [--limit <n>]",
    "",
    "Alias for `chdf explore --tab ops` opening directly on the Drizzle-Studio catalog and",
    "migrations tab.",
  ].join("\n"),
  audience: [
    "Usage: chdf audience build <view.ts|.json> --data <bundle.json> --out <report.html> [--title <text>] [--strict[=false]] [--generated-at <iso>] [--key <secret> | --key-env <VAR> | --public-key <pem> | --public-key-file <path>] [--key-id <id>] [--require-signature] [--verify-bundle[=false]] [--json]",
    "",
    "Render a provenance-linked, zero-CDN, CSP-strict single-file Tufte-slate HTML report",
    "from an audience view definition and a StaticSealBundle or resolved query output JSON.",
    "",
    "Examples:",
    "  chdf audience build ./view.json --data ./static-bundle.json --out ./report.html",
    "  chdf audience build ./view.ts --data ./outputs.json --out ./report.html --title \"Q4 Review\" --json",
  ].join("\n"),
  incremental: [
    "Usage: chdf incremental <module> [export] [--export <name>] [--format <plan|feldera|json>] [--prefer <auto|clickhouse-incremental|clickhouse-refreshable|feldera-dbsp>] [--lateness <dur>] [--lateness-column <col>] [--view <name>] [--mv-db <db>] [--mv-table <table>] [--mv-view <view>] [--refresh <interval>] [--snapshot <catalog.json>] [--out <file>] [--json]",
    "",
    "Analyze exported Frame query(ies) and route each to ClickHouse incremental MV,",
    "ClickHouse refreshable MV, or Feldera/DBSP ANSI/Calcite SQL with role-inferred lateness.",
    "",
    "Examples:",
    "  chdf incremental ./queries.ts hourlySales --snapshot ./catalog.json",
    "  chdf incremental ./queries.ts livePnl --format feldera --lateness \"5 MINUTE\" --view live_pnl",
    "  chdf incremental ./queries.ts --json --prefer auto",
  ].join("\n"),
  "verify-receipt": [
    "Usage: chdf verify-receipt <file|-> [--hmac-key-env <VAR> | --hmac-key <secret>] [--public-key <pem|jwk|hex|b64> | --public-key-file <path>] [--expected-genesis <hash>] [--require-signature] [--json]",
    "",
    "Verify a single analytical receipt JSON, a receipt chain array, a ledger export object,",
    "or an NDJSON stream of receipts (`-` reads stdin). Exits 0 if valid, 1 otherwise.",
    "",
    "Security: prefer --hmac-key-env <VAR> over --hmac-key <secret> to avoid exposing secrets in argv.",
    "",
    "Examples:",
    "  chdf verify-receipt ./chain.ndjson --hmac-key-env CHDF_RECEIPT_KEY",
    "  cat ./receipt.json | chdf verify-receipt - --public-key-file ./ed25519-pub.pem --require-signature --json",
  ].join("\n"),
};

const USAGE = [
  "Usage: chdf <command> [options]",
  "",
  "Commands:",
  "  init     [--dir <path>] [--url <url>] [--pull] [--type-name <name>] [--skills [--agent claude|cursor|codex|all]] [--force] [--dry-run] [--json]",
  "  eval     <suite.json|suite.ts> [--snapshot <catalog.json>] [--model <module>] [--require-causal] [--allow-functions <f1,f2>] [--json]",
  "  pull     (--url <url> | --local | --ddl <schema.sql> | --file <path> | --s3/--r2/--gcs/--iceberg/--delta-lake/--source-url <url>) [--out <catalog.json>] [--types <d.ts> | --no-types | --types-dir <dir>] [--module <catalog.ts>] [--merge] [--watch [ms]] [--check] [--json]",
  "  diff     <a.json> <b.json> [--fail-on-diff] [--json]",
  "  migrate  --from <prev.json|url|ddl.sql> --to <next.json|url|ddl.sql> [--apply --url <ch> | --local] [--allow-destructive] [--json]",
  "  seed     --catalog <catalog.json|ddl.sql> [--url <ch-url> | --local [--path <dir>]] [--database <db>] [--dry-run] [--json]",
  "  seal     <module> --target <handlers|endpoints|views|direct|mv|static> [--snapshot <catalog.json>] [--out <dir>] [--format <row_binary|arrow|negotiated>] [--static-data <data.json>] [--static-format <json|arrow>] [--mv-db <db>] [--strip-governance] [--sign-key-env <VAR>] [--sign-key-id <id>] [--prune <deployed.json>] [--require-causal] [--no-assumptions] [--fail-on-advisory] [--json]",
  "  check    <module> [--snapshot <catalog.json>] [--now <iso>] [--require-causal] [--no-assumptions] [--fail-on-advisory] [--json]",
  "  doctor   (--url <url> | --local [--path <dir>]) [--json]",
  "  info     [--snapshot <catalog.json> | --url <url> | --local | --file <path>] [--db <d1,d2>] [--table <db.table>] [--json]",
  "  describe (--url <url> | --local | --file <path>) [--table <db.table>] [--snapshot <catalog.json>] [--db <d1,d2>] [--columns <c1,c2>] [--top <n>] [--exact] [--scan <bounded|full>] [--window <dur>] [--json]",
  "  head     (--url <url> | --local | --file <path>) [--table <db.table>] [--snapshot <catalog.json>] [--db <d1,d2>] [--columns <c1,c2>] [--limit <n>] [--max-width <n>] [--json | --csv | --ndjson]",
  "  run      <module> [export] [--export <name>] [--url <url> | --local | --file <path>] [--snapshot <catalog.json>] [--param <k=v> ...] [--now <iso>] [--sql | --dry-run] [--limit <n>] [--max-width <n>] [--json | --csv | --ndjson | --arrow | --format <fmt>]",
  "  query    <expr|module> [--file <path> | --url <url> | --local] [--catalog <catalog.json>] [--format <table|markdown|csv|tsv|json|ndjson|arrow|sql>] [--param <k=v> ...] [--limit <n>] [--now <iso>]",
  "  repl     [--file <path> | --url <url> | --local] [--catalog <catalog.json>] [--db <d1,d2>]",
  "  dev      [--port 8124] [--host 127.0.0.1] [--local [--path <dir>] | --url <remote>] [--ddl <schema.sql>] [--seed <file>] [--queries <queries.ts>] [--mcp] [--no-watch] [--guard]",
  "  explore  [--port 8125] [--host 127.0.0.1] [--url <url> | --local | --file <path> | --bundle <static-bundle.json>] [--table <db.table>] [--snapshot <catalog.json>] [--ddl <schema.sql>] [--tab <tab>]",
  "  studio   [--port 8125] [--host 127.0.0.1] [--url <url> | --local | --file <path> | --bundle <static-bundle.json>] [--table <db.table>] [--snapshot <catalog.json>] [--ddl <schema.sql>]",
  "  audience build <view.ts|.json> --data <bundle.json> --out <report.html> [--title <text>] [--strict[=false]] [--json]",
  "  incremental <module> [export] [--format <plan|feldera|json>] [--prefer <auto|clickhouse-incremental|clickhouse-refreshable|feldera-dbsp>] [--lateness <dur>] [--view <name>] [--mv-db <db>] [--json]",
  "  verify-receipt <file|-> [--hmac-key-env <VAR> | --hmac-key <secret>] [--public-key <key> | --public-key-file <path>] [--expected-genesis <hash>] [--require-signature] [--json]",
  "  mcp      [--url <url> | --local | --file <path>] [--snapshot <catalog.json>] [--model <module>] [--manifest <manifest.json>] [--allow-safe-plans] [--max-scan-rows <n>] [--max-scan-bytes <n>] [--max-rows <n>] [--require-causal]",
  "  explain  <module> [export] [--export <name>] [--mode <plan|pipeline|ast|syntax|estimate>] [--indexes] [--url <url> | --local | --file <path>] [--snapshot <catalog.json>] [--param <k=v> ...] [--now <iso>] [--json]",
  "  top      (--url <url> | --local [--path <dir>]) [--sealed] [--window 1h] [--limit 20] [--by hash|chdf|user] [--chdf-only] [--json]",
  "  audit    (--url <url> | --local [--path <dir>]) [--database <db>] [--warn-parts 300] [--limit 20] [--json]",
  "  guide    [name] [--search <query>] [--json]",
  "",
  "Global & short flags:",
  "  --help, -h       Show help (use `chdf <command> --help` for command details)",
  "  --version, -v    Print chdf version",
  "  -u, -f, -n, -o, -p, -j   Shorthands for --url, --file, --limit, --out, --param, --json",
  "",
  "Environment defaults:",
  "  CHDF_URL, CHDF_SNAPSHOT (or ./catalog.json in cwd), CHDF_DATABASE",
  "",
  "Auth flags (or CHDF_USER / CHDF_PASSWORD / CHDF_KEY / CHDF_TOKEN env):",
  "  --user <u> (--password-stdin | --password <p>) | --user <u> --key <k> | --token-stdin | --token <t>",
].join("\n");

type SkillAgent = "claude" | "cursor" | "codex";

const SKILL_TARGETS: Readonly<Record<SkillAgent, { readonly rel: string; readonly label: string }>> = {
  claude: { rel: ".claude/skills/chdf/SKILL.md", label: "Claude Code" },
  cursor: { rel: ".cursor/skills/chdf/SKILL.md", label: "Cursor" },
  codex: { rel: ".codex/skills/chdf/SKILL.md", label: "Codex" },
};

function buildAgentSkillMarkdown(agent: SkillAgent): string {
  const host = SKILL_TARGETS[agent].label;
  return `---
name: chdf
description: Build ClickHouse-native analytics with @chdf/chdf using fluent typed Frames, semantic models, sealed queries, checkCausal(), ledger(), guide(), and guardrailed MCP tools.
---

# chdf Skill (${host})

Use \`@chdf/chdf\` instead of hand-concatenated ClickHouse SQL strings. One fluent TypeScript chain compiles to one deterministic, parameterized ClickHouse \`SELECT\`.

## Core Workflow

1. **Discover before coding.** Run \`npx @chdf/chdf guide\` (or call \`guide()\` / \`searchDocs()\` / \`help("wavg")\`) and pull schema snapshots with \`npx @chdf/chdf pull --url <url> --out catalog.json --module catalog.ts\`.
2. **Parameterize values & quote identifiers (L8).** Never interpolate untrusted strings into SQL. Always pass runtime values via \`param("name")\` and bind them with \`.bind({ name })\` or sealed manifests.
3. **Prefer semantic models for agentic queries.** Define governed dimensions, measures, relations, and \`RequestPolicy\` allow-lists/RLS predicates via \`createModel()\`, \`safeValidateRequest()\`, and \`fromRequest()\`.
4. **Verify causality and proof ledger.** Inspect \`frame.roles()\`, \`frame.advise()\`, \`frame.checkCausal()\`, and \`frame.ledger()\` before trusting time-series metrics or backtests. Eliminate look-ahead violations and review any \`assumed\` / \`opaque\` ledger verdicts.
5. **Evaluate & freeze production queries.**
   - Run \`npx @chdf/chdf check <queries.ts> --require-causal\` for offline compilation and governance audits.
   - Curate a Verified Query Repository (VQR) and gate CI with \`npx @chdf/chdf eval <vqr.json> --snapshot catalog.json --model model.ts\`.
   - Freeze approved queries into content-addressed manifests with \`seal()\` / \`npx @chdf/chdf seal --target endpoints --server-param tenant_id\`, then serve them via \`createSealedHandler()\`.
6. **Expose safely to agents via MCP & AI SDK tools.**
   - Import from \`@chdf/chdf/mcp\` (zero runtime dependencies, zero \`core.gzip\` cost).
   - Use \`createMcpHandler({ authorize, oauth })\` for per-tenant isolated HTTP hosting with RFC 9728 OAuth 2.1 metadata, MCP \`2026-07-28\`, safety \`annotations\`, \`prompts/list\`, and VQR tools (\`list_verified_queries\`, \`match_verified_query\`).
   - Use \`toAiTools(target, { softScanRows, softScanBytes })\` for Vercel AI SDK v5/v6 and Mastra tools with Standard JSON Schema v1, compact \`toModelOutput()\`, and async \`needsApproval()\`.
   - Run \`npx @chdf/chdf mcp --snapshot catalog.json --model model.ts --require-causal\` for local stdio MCP sessions.

## ClickHouse-Native Idioms

- Filter on sorting-key columns (\`frame.info()\`) first so granule pruning stays effective.
- Leave \`query_safe_plan\` disabled unless explicitly needed (\`allowSafePlans: true\`, strict \`allowFunctions\`).
- Keep \`core\` imports pure (L10): inspect SQL/IR/ledger synchronously via \`.sql()\`, \`.toIR()\`, \`.ledger()\`, and \`.checkCausal()\`.
- Never bypass \`RequestPolicy.requiredFilters\` or pass client values into \`serverParams\`.
`;
}

/** Programmatic entry point for the `chdf` CLI. Returns process exit code (`0` on success). */
export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    io.stdout(USAGE);
    return 0;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    io.stdout(`chdf ${COMPILER_VERSION}`);
    return 0;
  }

  const ddIdx = rest.indexOf("--");
  const flagSlice = ddIdx >= 0 ? rest.slice(0, ddIdx) : rest;
  const wantsJsonError = flagSlice.some((arg) => arg === "--json" || arg === "--json=true" || arg === "-j" || arg === "-j=true");

  try {
    const { positional, flags, multiFlags, params, unknownShort, missingValues, invalidBools } = parseFlags(rest);
    if (cmd in SUBCOMMAND_USAGE) {
      if (flags["help"] === true) {
        io.stdout(SUBCOMMAND_USAGE[cmd]!);
        return 0;
      }
      validateCommandFlags(cmd, flags, params, unknownShort, missingValues, invalidBools);
    }
    if (cmd === "eval") {
      const suitePath = positional[0];
      if (!suitePath) fail("E-TYPE", "chdf eval requires a VQR / golden eval suite path: chdf eval <suite.json|suite.ts>.");
      if (positional.length > 1) fail("E-TYPE", `chdf eval accepts one suite path (got ${positional.length}).`);
      const asJson = flags["json"] === true;
      const requireCausal = flags["require-causal"] === true;
      const allowFunctionsRaw = strFlag(flags, "allow-functions");
      const allowFunctions = allowFunctionsRaw
        ? allowFunctionsRaw.split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      const resolvedSnap = resolveCliSnapshot(flags);
      const loadedSnap = resolvedSnap ? loadCliSnapshot(resolvedSnap) : undefined;
      const cat = loadedSnap ? (catalog(loadedSnap) as Catalog) : undefined;

      let loadedModel: SemanticModel<any, any> | undefined;
      const modelPath = strFlag(flags, "model");
      if (modelPath) {
        const mod = await importUserModule(modelPath);
        const candidate = (mod["model"] ?? mod["default"]) as Record<string, unknown> | undefined;
        if (
          !candidate ||
          typeof candidate !== "object" ||
          typeof candidate["describe"] !== "function" ||
          typeof candidate["safeValidateRequest"] !== "function" ||
          typeof candidate["request"] !== "function"
        ) {
          fail("E-TYPE", `Model module ${JSON.stringify(modelPath)} must export a SemanticModel (named \`model\` or default export).`);
        }
        loadedModel = candidate as unknown as SemanticModel<any, any>;
      }

      const absSuite = resolve(suitePath);
      let rawSuite: unknown;
      if (absSuite.toLowerCase().endsWith(".json")) {
        rawSuite = JSON.parse(readFileSync(absSuite, "utf8")) as unknown;
      } else {
        const mod = await importUserModule(suitePath);
        rawSuite = mod["verifiedQueries"] ?? mod["queries"] ?? mod["cases"] ?? mod["suite"] ?? mod["default"];
      }
      let entries: readonly VerifiedQueryEntry[];
      if (Array.isArray(rawSuite)) {
        entries = rawSuite as readonly VerifiedQueryEntry[];
      } else if (rawSuite && typeof rawSuite === "object") {
        const rec = rawSuite as Record<string, unknown>;
        const arr = rec["verifiedQueries"] ?? rec["queries"] ?? rec["cases"];
        if (!Array.isArray(arr)) {
          fail("E-TYPE", `Eval suite ${JSON.stringify(suitePath)} must be an array or an object containing \`verifiedQueries\`, \`queries\`, or \`cases\`.`);
        }
        entries = arr as readonly VerifiedQueryEntry[];
      } else {
        fail("E-TYPE", `Eval suite ${JSON.stringify(suitePath)} must export an array of VerifiedQueryEntry items.`);
      }

      const results = evaluateVerifiedQueries(entries, {
        ...(cat ? { catalog: cat } : {}),
        ...(loadedModel ? { model: loadedModel } : {}),
        allowFunctions,
        requireCausal,
      });
      const passed = results.filter((r) => r.ok).length;
      const failed = results.length - passed;
      if (asJson) {
        io.stdout(JSON.stringify({ ok: failed === 0, passed, failed, total: results.length, results }, jsonReplacer, 2));
      } else {
        const rows = results.map((r) => [
          r.id,
          r.ok ? "PASS" : "FAIL",
          r.planHash ? r.planHash.slice(0, 12) : "-",
          r.planHashMatch === null ? "-" : r.planHashMatch ? "match" : "mismatch",
          r.causal === null ? "-" : r.causal.ok ? "ok" : "fail",
          r.errors.join("; "),
        ]);
        io.stdout(formatAlignedTable(["id", "status", "planHash", "hashMatch", "causal", "notes"], rows));
        io.stdout(`Evaluated ${results.length} verified query(ies): ${passed} passed, ${failed} failed.`);
      }
      return failed === 0 ? 0 : 1;
    }
    if (cmd === "init") {
      if (positional.length > 1) {
        fail("E-TYPE", `chdf init accepts at most one directory argument (got ${positional.length}).`, {
          suggestion: `Run "chdf init --help" to see supported options.`,
        });
      }
      const targetDir = resolve(strFlag(flags, "dir") ?? positional[0] ?? ".");
      const force = flags["force"] === true;
      const dryRun = flags["dry-run"] === true;
      const asJson = flags["json"] === true;

      if (flags["skills"] === true) {
        const rawAgent = strFlag(flags, "agent") ?? "all";
        let agents: readonly SkillAgent[];
        if (rawAgent === "all") agents = ["claude", "cursor", "codex"];
        else if (rawAgent === "claude" || rawAgent === "cursor" || rawAgent === "codex") agents = [rawAgent];
        else fail("E-TYPE", `Invalid --agent ${JSON.stringify(rawAgent)}; expected claude, cursor, codex, or all.`);

        const skillTargets = agents.map((agent) => ({
          agent,
          rel: SKILL_TARGETS[agent].rel,
          path: join(targetDir, SKILL_TARGETS[agent].rel),
        }));
        const existingSkills = skillTargets.filter((entry) => existsSync(entry.path));
        if (existingSkills.length > 0 && !force) {
          fail("E-TYPE", `Refusing to overwrite existing skill file(s) in ${targetDir}: ${existingSkills.map((e) => e.rel).join(", ")}.`, {
            suggestion: "Pass --force to overwrite existing SKILL.md files or --dir <path> to write elsewhere.",
          });
        }
        if (dryRun) {
          if (asJson) {
            io.stdout(
              JSON.stringify(
                {
                  ok: true,
                  dryRun: true,
                  dir: targetDir,
                  agent: rawAgent,
                  files: skillTargets.map((entry) => ({
                    agent: entry.agent,
                    rel: entry.rel,
                    path: entry.path,
                    action: existsSync(entry.path) ? "overwrite" : "create",
                  })),
                },
                jsonReplacer,
                2,
              ),
            );
            return 0;
          }
          io.stdout(
            [
              `Dry run (no skill files written) in ${targetDir}:`,
              ...skillTargets.map((entry) => `  ${existsSync(entry.path) ? "overwrite" : "create"}  ${entry.path}`),
            ].join("\n"),
          );
          return 0;
        }
        for (const entry of skillTargets) {
          mkdirSync(dirname(entry.path), { recursive: true });
          writeFileSync(entry.path, buildAgentSkillMarkdown(entry.agent), "utf8");
        }
        if (asJson) {
          io.stdout(
            JSON.stringify(
              {
                ok: true,
                dryRun: false,
                dir: targetDir,
                agent: rawAgent,
                files: skillTargets.map((entry) => entry.path),
              },
              jsonReplacer,
              2,
            ),
          );
          return 0;
        }
        io.stdout(
          [
            `Emitted ${skillTargets.length} chdf agent skill pack(s) in ${targetDir}:`,
            ...skillTargets.map((entry) => `  wrote ${entry.rel}`),
          ].join("\n"),
        );
        return 0;
      }

      const rawUrl = strFlag(flags, "url") ?? process.env["CHDF_URL"] ?? "https://play.clickhouse.com";
      const url = rawUrl.replace(/\/+$/, "") || rawUrl;
      const isPlay = url === "https://play.clickhouse.com";
      const typeName = strFlag(flags, "type-name") ?? "Chdf";
      if (!isValidTsTypeName(typeName)) {
        fail("E-TYPE", `chdf init --type-name must be a valid non-reserved TypeScript identifier (got ${JSON.stringify(typeName)}).`);
      }
      const pulledAt = strFlag(flags, "now") ?? new Date().toISOString().replace(/\.\d+Z$/, "Z");
      const doPull = flags["pull"] === true;

      const corePaths = [
        { rel: "catalog.ts", path: join(targetDir, "catalog.ts") },
        { rel: "chdf.example.ts", path: join(targetDir, "chdf.example.ts") },
      ] as const;
      const tsconfigEntry = { rel: "tsconfig.json", path: join(targetDir, "tsconfig.json") } as const;
      const hasTsconfig = existsSync(tsconfigEntry.path);
      const writePaths = hasTsconfig ? corePaths : [...corePaths, tsconfigEntry];
      const skippedPaths = hasTsconfig ? [tsconfigEntry] : [];

      const existing = corePaths.filter((entry) => existsSync(entry.path));
      if (existing.length > 0 && !force) {
        fail("E-TYPE", `Refusing to overwrite existing file(s) in ${targetDir}: ${existing.map((e) => e.rel).join(", ")}.`, {
          suggestion: "Pass --force to overwrite existing files or --dir <path> to scaffold in a separate directory.",
        });
      }

      if (dryRun) {
        if (asJson) {
          io.stdout(
            JSON.stringify(
              {
                ok: true,
                dryRun: true,
                dir: targetDir,
                source: doPull ? url : "offline-starter",
                files: [
                  ...writePaths.map((entry) => ({ rel: entry.rel, path: entry.path, action: existsSync(entry.path) ? "overwrite" : "create" })),
                  ...skippedPaths.map((entry) => ({ rel: entry.rel, path: entry.path, action: "skip" })),
                ],
              },
              jsonReplacer,
              2,
            ),
          );
          return 0;
        }
        const lines = [
          `Dry run (no files written) in ${targetDir}:`,
          ...writePaths.map((entry) => `  ${existsSync(entry.path) ? "overwrite" : "create"}  ${entry.path}`),
          ...skippedPaths.map((entry) => `  skip    ${entry.path} (already exists)`),
          `Source: ${doPull ? `live pull from ${url}` : "offline starter snapshot (default.uk_price_paid)"}`,
        ];
        io.stdout(lines.join("\n"));
        return 0;
      }

      let snapshot: CatalogSnapshot;
      if (doPull) {
        const explicitAuth = await authFromFlags(flags, io);
        const pullAuth = explicitAuth ?? (isPlay ? { basic: { user: "play", password: "" } } : undefined);
        const pulled = await pullServerSnapshot({ flags, multiFlags, url, local: false, auth: pullAuth });
        for (const w of pulled.warnings) io.stderr(w);
        snapshot = pulled.snapshot;
      } else {
        snapshot = starterPlaySnapshot(pulledAt);
      }

      const contents: Readonly<Record<string, string>> = {
        "catalog.ts": moduleOf(snapshot, { typeName, contracts: "@chdf/chdf", docs: true }),
        "chdf.example.ts": buildStarterExampleTs({
          url,
          isPlay,
          snapshot,
          user: strFlag(flags, "user") ?? process.env["CHDF_USER"],
        }),
        "tsconfig.json": STARTER_TSCONFIG,
      };

      mkdirSync(targetDir, { recursive: true });
      for (const entry of writePaths) {
        writeFileSync(entry.path, contents[entry.rel]!, "utf8");
      }

      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              ok: true,
              dryRun: false,
              dir: targetDir,
              source: doPull ? url : "offline-starter",
              catalogVersion: snapshot.catalogVersion,
              tables: snapshot.tables.length,
              files: writePaths.map((entry) => entry.path),
              ...(skippedPaths.length > 0 ? { skipped: skippedPaths.map((entry) => entry.path) } : {}),
            },
            jsonReplacer,
            2,
          ),
        );
        return 0;
      }

      const nextSteps = [
        `Initialized chdf starter project in ${targetDir} (${doPull ? `pulled ${snapshot.tables.length} table(s) from ${url}` : "offline starter schema"}):`,
        ...writePaths.map((entry) => `  wrote ${entry.rel}`),
        ...skippedPaths.map((entry) => `  skipped ${entry.rel} (already exists)`),
        "",
        "Next steps:",
        ...(doPull || isPlay
          ? []
          : [
              `  npx @chdf/chdf pull --url ${url} --module catalog.ts${typeName !== "Chdf" ? ` --type-name ${typeName}` : ""}`,
            ]),
        `  npx @chdf/chdf check ${join(targetDir === resolve(".") ? "." : targetDir, "chdf.example.ts")}`,
        `  node ${join(targetDir === resolve(".") ? "." : targetDir, "chdf.example.ts")}`,
      ];
      io.stdout(nextSteps.join("\n"));
      return 0;
    }
    if (cmd === "guide") {
      const asJson = flags["json"] === true;
      const searchQ = strFlag(flags, "search");
      if (searchQ !== undefined) {
        const hits = searchDocs(searchQ);
        if (asJson) {
          io.stdout(JSON.stringify({ query: searchQ, count: hits.length, matches: hits }, jsonReplacer, 2));
        } else {
          io.stdout(
            hits.length
              ? hits.map((h) => `${h.name} (${h.category}) — ${h.summary}`).join("\n")
              : `No chdf functions matched "${searchQ}".`,
          );
        }
        return 0;
      }
      const topic = positional[0];
      if (asJson) {
        if (topic) {
          const matches = lookupDoc(topic);
          io.stdout(JSON.stringify({ topic, count: matches.length, matches, text: help(topic) }, jsonReplacer, 2));
        } else {
          const all = functionDocs();
          io.stdout(JSON.stringify({ count: all.length, functions: all, text: guide().trimEnd() }, jsonReplacer, 2));
        }
        return 0;
      }
      io.stdout(topic ? help(topic) : guide().trimEnd());
      return 0;
    }

    if (cmd === "doctor") {
      const target = resolveConnectionTarget(flags);
      if (target.mode === "none") fail("E-TYPE", "chdf doctor requires --url <url> (or CHDF_URL) or --local.");
      const asJson = flags["json"] === true;
      const auth = await authFromFlags(flags, io);
      const transport =
        target.mode === "local"
          ? createChdbTransport({ path: target.path })
          : createDirectTransport({ url: target.url!, ...(auth ? { auth } : {}) });
      try {
        const { capabilities } = await transport.probe();
        const report = buildDoctorReport(capabilities);
        io.stdout(asJson ? JSON.stringify({ ...report, capabilities }, jsonReplacer, 2) : report.text);
        return 0;
      } finally {
        if ("close" in transport && typeof transport.close === "function") await transport.close();
      }
    }

    if (cmd === "info") {
      const explicitSnap = strFlag(flags, "snapshot");
      const fileFlag = strFlag(flags, "file");
      const explicitUrl = strFlag(flags, "url");
      const hasExplicitLive = Boolean(explicitUrl !== undefined || fileFlag || flags["local"] === true || strFlag(flags, "path") !== undefined);
      const envSnap = !explicitSnap && !hasExplicitLive ? process.env["CHDF_SNAPSHOT"]?.trim() || undefined : undefined;
      const target = resolveConnectionTarget(flags, process.env, {
        ignoreEnv: Boolean(explicitSnap || envSnap || fileFlag),
      });
      const local = target.mode === "local" || (Boolean(fileFlag) && target.mode === "none");
      const url = target.mode === "remote" ? target.url : undefined;
      const autoSnapResolved =
        !explicitSnap && !envSnap && !url && !local && !fileFlag
          ? resolveCliSnapshot(flags, { allowEnv: false, allowAuto: true })
          : undefined;
      const resolvedSnap = explicitSnap
        ? { path: explicitSnap, source: "flag" as const }
        : envSnap
          ? { path: envSnap, source: "env" as const }
          : autoSnapResolved;
      const snap = resolvedSnap ? loadCliSnapshot(resolvedSnap) : undefined;
      const tableArg = strFlag(flags, "table") ?? positional[0];
      const asJson = flags["json"] === true;
      const databases = dbListFromFlags(multiFlags) ?? envDatabaseList();
      const defaultDb = databases?.[0];
      if (!snap && !url && !local && !fileFlag) {
        fail("E-TYPE", "chdf info requires --snapshot <catalog.json> (or CHDF_SNAPSHOT / ./catalog.json), --url <url> (or CHDF_URL), --local, or --file <path>.");
      }
      if (snap) {
        const cat = catalog(snap) as Catalog;
        if (tableArg) {
          const { database, table, handle } = resolveTableTarget(
            cat.db as unknown as Record<string, Record<string, unknown>>,
            tableArg,
            defaultDb,
          );
          const info = (handle as { info(): FrameInfo }).info();
          io.stdout(asJson ? JSON.stringify(info, jsonReplacer, 2) : formatFrameInfoText(`${database}.${table}`, info));
        } else {
          const info = cat.info();
          io.stdout(asJson ? JSON.stringify(info, jsonReplacer, 2) : formatCatalogInfoText(info, snap.dictionaries.length));
        }
        return 0;
      }
      const auth = await authFromFlags(flags, io);
      const conn = local
        ? await connectLocal({ path: target.path, ...(databases?.length ? { databases } : {}) })
        : await connect({ url: url!, ...(auth ? { auth } : {}), ...(databases?.length ? { databases } : {}) });
      try {
        if (fileFlag) {
          const { descriptor, label } = fileSourceFromFlags(flags);
          const frame = await openSource(conn, descriptor);
          const info = frame.info();
          io.stdout(asJson ? JSON.stringify(info, jsonReplacer, 2) : formatFrameInfoText(label, info));
        } else if (tableArg) {
          const { database, table, handle } = resolveTableTarget(
            conn.db as unknown as Record<string, Record<string, unknown>>,
            tableArg,
            defaultDb,
          );
          const info = (handle as { info(): FrameInfo }).info();
          io.stdout(asJson ? JSON.stringify(info, jsonReplacer, 2) : formatFrameInfoText(`${database}.${table}`, info));
        } else {
          const info = conn.info();
          const connSnap = connectionSnapshot(conn);
          io.stdout(asJson ? JSON.stringify(info, jsonReplacer, 2) : formatCatalogInfoText(info, connSnap?.dictionaries.length ?? 0));
        }
        return 0;
      } finally {
        await conn.disconnect();
      }
    }

    if (cmd === "describe") {
      const fileFlag = strFlag(flags, "file");
      const target = resolveConnectionTarget(flags, process.env, { ignoreEnv: Boolean(fileFlag) });
      const local = target.mode === "local" || (Boolean(fileFlag) && target.mode === "none");
      const url = target.mode === "remote" ? target.url : undefined;
      if (!local && !url && !fileFlag) fail("E-TYPE", "chdf describe requires --url <url> (or CHDF_URL), --local, or --file <path>.");
      const tableArg = strFlag(flags, "table") ?? positional[0];
      if (!fileFlag && !tableArg) fail("E-TYPE", "chdf describe requires --table <db.table> (or positional <db.table>).");
      const asJson = flags["json"] === true;
      const columns = columnsFromFlags(multiFlags);
      let top: number | undefined;
      if (flags["top"] !== undefined) {
        const rawTop = strFlag(flags, "top");
        const parsedTop = rawTop && /^\d+$/.test(rawTop) ? Number(rawTop) : NaN;
        if (!Number.isSafeInteger(parsedTop) || parsedTop < 0) fail("E-TYPE", "chdf describe --top must be a non-negative integer.");
        top = parsedTop;
      }
      const exact = flags["exact"] === true ? true : undefined;
      const scanFlag = strFlag(flags, "scan");
      if (scanFlag !== undefined && scanFlag !== "bounded" && scanFlag !== "full") {
        fail("E-TYPE", `chdf describe --scan must be "bounded" or "full", got ${JSON.stringify(scanFlag)}.`);
      }
      const windowFlag = strFlag(flags, "window") as FixedDurationInput | undefined;
      const auth = await authFromFlags(flags, io);
      const inferredDb = tableArg?.includes(".") ? [tableArg.slice(0, tableArg.indexOf("."))] : undefined;
      const databases = dbListFromFlags(multiFlags) ?? inferredDb ?? envDatabaseList();
      const defaultDb = databases?.[0];
      const resolvedSnap = !fileFlag ? resolveCliSnapshot(flags, { allowAuto: !target.explicit }) : undefined;
      const loadedSnap = resolvedSnap ? loadCliSnapshot(resolvedSnap) : undefined;
      const snap =
        loadedSnap && (resolvedSnap!.source !== "auto" || (tableArg !== undefined && snapshotContainsTable(loadedSnap, tableArg, defaultDb)))
          ? loadedSnap
          : undefined;
      let conn;
      if (snap) {
        conn = await openSnapshotConnection(snap, local, target.path, url, auth);
      } else if (local) {
        conn = await connectLocal({ path: target.path, ...(databases?.length ? { databases } : {}) });
      } else {
        conn = await connect({ url: url!, ...(auth ? { auth } : {}), ...(databases?.length ? { databases } : {}) });
      }
      try {
        const descOpts = {
          ...(columns?.length ? { columns } : {}),
          ...(top !== undefined ? { top } : {}),
          ...(exact !== undefined ? { exact } : {}),
          ...(scanFlag ? { scan: scanFlag as "bounded" | "full" } : {}),
          ...(windowFlag ? { window: windowFlag } : {}),
        };
        if (fileFlag) {
          const { descriptor, label } = fileSourceFromFlags(flags);
          const frame = await openSource(conn, descriptor);
          const profile = await frame.describe(descOpts);
          io.stdout(asJson ? JSON.stringify(profile, jsonReplacer, 2) : formatProfileText(label, profile));
        } else {
          const { database, table, handle } = resolveTableTarget(
            conn.db as unknown as Record<string, Record<string, unknown>>,
            tableArg!,
            defaultDb,
          );
          const profile = await (handle as { describe(o?: unknown): Promise<Profile> }).describe(descOpts);
          io.stdout(asJson ? JSON.stringify(profile, jsonReplacer, 2) : formatProfileText(`${database}.${table}`, profile));
        }
        return 0;
      } finally {
        await conn.disconnect();
      }
    }

    if (cmd === "pull") {
      if (positional.length > 0) {
        fail("E-TYPE", `chdf pull does not take positional arguments (got ${JSON.stringify(positional[0])}).`, {
          suggestion: `Run "chdf pull --help" to see supported options.`,
        });
      }
      if (flags["types"] !== undefined && flags["no-types"] === true) {
        fail("E-TYPE", "Cannot combine --types and --no-types.");
      }
      const checkMode = flags["check"] === true;
      const mergeMode = flags["merge"] === true;
      const watchFlag = flags["watch"];
      let watchMs: number | undefined;
      if (watchFlag !== undefined) {
        if (checkMode) fail("E-TYPE", "Cannot combine --watch and --check.");
        if (watchFlag === true) {
          watchMs = 2000;
        } else {
          const parsed = typeof watchFlag === "string" && /^\d+$/.test(watchFlag) ? Number(watchFlag) : NaN;
          if (!Number.isSafeInteger(parsed) || parsed < 10) {
            fail("E-TYPE", `chdf pull --watch expects an interval in milliseconds (>= 10), got ${JSON.stringify(watchFlag)}.`);
          }
          watchMs = parsed;
        }
      }

      const fileFlag = strFlag(flags, "file");
      const ddlFlag = strFlag(flags, "ddl");
      const icebergRestFlag = strFlag(flags, "iceberg-rest");
      const remoteSource = remoteSourceFromFlags(flags);
      const sourceCount = (fileFlag ? 1 : 0) + (ddlFlag ? 1 : 0) + (icebergRestFlag ? 1 : 0) + (remoteSource ? 1 : 0);
      if (sourceCount > 1) {
        fail("E-TYPE", "chdf pull accepts only one source mode (--file, --ddl, --iceberg-rest, or one remote source flag) at a time.");
      }
      const explicitUrl = strFlag(flags, "url");
      const explicitLocal = flags["local"] === true;
      if (ddlFlag) {
        if (explicitUrl || explicitLocal || flags["path"] !== undefined) {
          fail("E-TYPE", "chdf pull --ddl is offline and cannot be combined with --url, --local, or --path.");
        }
        if (flags["profile"] === true || flags["profile-rows"] !== undefined || flags["no-stats"] === true) {
          fail("E-TYPE", "chdf pull --ddl does not support --profile, --profile-rows, or --no-stats.");
        }
        if (flags["file-format"] !== undefined || flags["format"] !== undefined || flags["compression"] !== undefined || flags["sqlite-table"] !== undefined || flags["named-collection"] !== undefined || flags["nosign"] === true) {
          fail("E-TYPE", "chdf pull --ddl does not support --file-format, --format, --compression, --sqlite-table, --named-collection, or --nosign.");
        }
      }
      if (icebergRestFlag) {
        if (explicitUrl || explicitLocal || flags["path"] !== undefined) {
          fail("E-TYPE", "chdf pull --iceberg-rest is serverless and cannot be combined with --url, --local, or --path.");
        }
        if (flags["token"] !== undefined && flags["env"] !== undefined) {
          fail("E-TYPE", "chdf pull --iceberg-rest cannot combine --token and --env.");
        }
      }
      const target =
        ddlFlag || icebergRestFlag
          ? { mode: "none" as const, path: ":memory:", source: "none" as const, explicit: false }
          : resolveConnectionTarget(flags, process.env, { ignoreEnv: Boolean(fileFlag || remoteSource) });
      const url = target.mode === "remote" ? target.url : undefined;
      const local = !ddlFlag && !icebergRestFlag && (target.mode === "local" || (Boolean(fileFlag || remoteSource) && target.mode === "none"));
      const chdbPath = target.path;
      if (!ddlFlag && !icebergRestFlag && !local && !url && !fileFlag && !remoteSource) {
        fail("E-TYPE", "chdf pull requires --url <url> (or CHDF_URL), --local, --ddl <schema.sql>, --file <path>, --iceberg-rest <url>, or a remote source flag (--s3, --r2, --gcs, --iceberg, --delta-lake, --source-url).");
      }

      const asJson = flags["json"] === true;
      const explicitOut = strFlag(flags, "out");
      const explicitTypes = strFlag(flags, "types");
      const typesDirPath = strFlag(flags, "types-dir");
      const modulePath = strFlag(flags, "module");
      const noTypes = flags["no-types"] === true;
      const writeJson = Boolean(explicitOut) || !modulePath;
      const outPath = resolve(explicitOut ?? "catalog.json");
      const resolvedTypesPath = noTypes
        ? undefined
        : explicitTypes
          ? resolve(explicitTypes)
          : writeJson && !typesDirPath
            ? resolve(defaultTypesPath(outPath))
            : undefined;
      const resolvedModulePath = modulePath ? resolve(modulePath) : undefined;
      const typeName = strFlag(flags, "type-name") ?? "Chdf";
      if (!isValidTsTypeName(typeName)) {
        fail("E-TYPE", `Invalid --type-name ${JSON.stringify(typeName)}; must be a valid non-reserved TypeScript identifier.`);
      }
      const contractsSpec = strFlag(flags, "contracts") ?? "@chdf/chdf";
      const emitDocs = flags["no-docs"] !== true;
      const explicitNow = strFlag(flags, "now");

      const applySourceOverlay = (
        rawSnapshot: CatalogSnapshot,
        overlay: ReturnType<typeof parseOverlay>,
      ): CatalogSnapshot => {
        const tb = rawSnapshot.tables[0]!;
        return snapshotOf({
          serverVersion: rawSnapshot.serverVersion,
          pulledAt: rawSnapshot.pulledAt,
          tables: [
            {
              database: tb.database,
              name: tb.table,
              engine: tb.engine,
              sorting_key: "",
              primary_key: "",
              partition_key: "",
              sampling_key: "",
              definition: "",
              ...(tb.comment ? { comment: tb.comment } : {}),
            },
          ],
          columns: tb.columns.map((c) => ({
            database: tb.database,
            table: tb.table,
            name: c.name,
            ordinal: String(c.position),
            type: c.typeText,
            default_kind: c.defaultKind ?? "",
            sorting: "0",
            primary: "0",
            partition: "0",
            sampling: "0",
            ...(c.comment ? { comment: c.comment } : {}),
          })),
          ...(overlay.annotations ? { annotations: overlay.annotations } : {}),
          ...(overlay.semantics ? { semantics: overlay.semantics } : {}),
          stats: false,
        });
      };

      const finishPull = (
        incomingSnapshot: CatalogSnapshot,
        warnings: readonly string[],
        label: string,
        profiledNote: string,
        emitUnchanged = true,
      ): { readonly code: number; readonly snapshot: CatalogSnapshot; readonly changed: boolean } => {
        const existingSnap = tryReadExistingSnapshot(outPath);
        let snapshot = mergeMode && existingSnap ? mergeSnapshots(existingSnap, incomingSnapshot) : incomingSnapshot;

        if (checkMode) {
          if (!existsSync(outPath)) {
            fail("E-NAME", `chdf pull --check requires an existing snapshot at ${outPath}.`, {
              suggestion: `Run "chdf pull --out ${strFlag(flags, "out") ?? "catalog.json"}" first to create the baseline snapshot.`,
            });
          }
          const existing = JSON.parse(readFileSync(outPath, "utf8")) as CatalogSnapshot;
          const diff = diffCatalogs(existing, snapshot);
          if (asJson) {
            io.stdout(
              JSON.stringify(
                {
                  ok: !diff.hasDiff,
                  check: true,
                  out: outPath,
                  catalogVersion: snapshot.catalogVersion,
                  diff,
                  ...(warnings.length ? { warnings } : {}),
                },
                jsonReplacer,
                2,
              ),
            );
          } else {
            for (const w of warnings) io.stderr(w);
            if (!diff.hasDiff) {
              io.stdout(`Catalog snapshot at ${outPath} is up to date (version ${snapshot.catalogVersion}).`);
            } else {
              io.stdout(`Catalog drift detected against ${outPath}:\n${formatCatalogDiff(diff)}`);
            }
          }
          return { code: diff.hasDiff ? 1 : 0, snapshot, changed: diff.hasDiff };
        }

        // Preserve pulledAt when canonical schema content (everything except pulledAt) is unchanged.
        const unchanged = existingSnap !== undefined && sameSnapshotContent(existingSnap, snapshot);
        if (!explicitNow && unchanged) {
          snapshot = { ...snapshot, pulledAt: existingSnap.pulledAt };
        }

        let anyWritten = false;
        if (writeJson) {
          anyWritten = writeFileIfChanged(outPath, `${JSON.stringify(snapshot, null, 2)}\n`) || anyWritten;
        }
        const writtenTypeFiles: string[] = [];
        if (resolvedTypesPath) {
          const dtsText = typesOf(snapshot, typeName, contractsSpec, { docs: emitDocs });
          anyWritten = writeFileIfChanged(resolvedTypesPath, dtsText) || anyWritten;
          writtenTypeFiles.push(resolvedTypesPath);
        }
        if (typesDirPath) {
          const resolvedDir = resolve(typesDirPath);
          mkdirSync(resolvedDir, { recursive: true });
          const files = typesDirOf(snapshot, typeName, contractsSpec, { docs: emitDocs });
          for (const [relPath, content] of Object.entries(files)) {
            const targetFile = resolve(resolvedDir, relPath);
            anyWritten = writeFileIfChanged(targetFile, content) || anyWritten;
            writtenTypeFiles.push(targetFile);
          }
        }
        if (resolvedModulePath) {
          const modText = moduleOf(snapshot, { typeName, contracts: contractsSpec, docs: emitDocs });
          anyWritten = writeFileIfChanged(resolvedModulePath, modText) || anyWritten;
        }

        if (emitUnchanged || anyWritten) {
          if (asJson) {
            io.stdout(
              JSON.stringify(
                {
                  ok: true,
                  ...(writeJson ? { out: outPath } : {}),
                  tables: snapshot.tables.length,
                  dictionaries: snapshot.dictionaries.length,
                  catalogVersion: snapshot.catalogVersion,
                  unchanged,
                  ...(resolvedTypesPath ? { types: resolvedTypesPath } : {}),
                  ...(typesDirPath ? { typesDir: resolve(typesDirPath), typesFiles: writtenTypeFiles } : {}),
                  ...(resolvedModulePath ? { module: resolvedModulePath } : {}),
                  ...(flags["profile"] === true ? { profiledColumns: snapshot.observations?.length ?? 0 } : {}),
                  ...(warnings.length ? { warnings } : {}),
                },
                jsonReplacer,
                2,
              ),
            );
          } else {
            for (const w of warnings) io.stderr(w);
            const dests = [
              ...(writeJson ? [outPath] : []),
              ...(resolvedTypesPath ? [resolvedTypesPath] : []),
              ...(typesDirPath ? [`${writtenTypeFiles.length} type module(s) -> ${resolve(typesDirPath)}`] : []),
              ...(resolvedModulePath ? [resolvedModulePath] : []),
            ].join(", ");
            io.stdout(`${label}${profiledNote} -> ${dests} (version ${snapshot.catalogVersion}${unchanged ? ", unchanged" : ""})`);
          }
        }
        return { code: 0, snapshot, changed: anyWritten };
      };

      const executePullOnce = async (emitUnchanged: boolean): Promise<{ readonly code: number; readonly snapshot: CatalogSnapshot; readonly changed: boolean }> => {
        const pulledAt = explicitNow ?? new Date().toISOString().replace(/\.\d+Z$/, "Z");

        if (ddlFlag) {
          if (flags["overlay"] === true) fail("E-TYPE", "chdf pull --overlay requires a file path.");
          const overlayPath = strFlag(flags, "overlay");
          const overlay = overlayPath ? parseOverlay(readFileSync(resolve(overlayPath), "utf8")) : undefined;
          const dbList = dbListFromFlags(multiFlags);
          const defaultDb = dbList?.[0] ?? envDatabaseList()?.[0] ?? "default";
          const includePatterns = multiStrFlag(multiFlags, "table").flatMap((raw) => parseTablePatterns(raw, "--table"));
          const excludePatterns = multiStrFlag(multiFlags, "exclude").flatMap((raw) => parseTablePatterns(raw, "--exclude"));
          const matchesFilter = includePatterns.length > 0 || excludePatterns.length > 0
            ? compileTableFilter({ include: includePatterns, exclude: excludePatterns })
            : undefined;
          const ddlText = readFileSync(resolve(ddlFlag), "utf8");
          let snapshot = fromDdl(ddlText, {
            database: defaultDb,
            pulledAt,
            ...(overlay?.annotations ? { annotations: overlay.annotations } : {}),
            ...(overlay?.semantics ? { semantics: overlay.semantics } : {}),
          });
          if (matchesFilter) {
            const tables = snapshot.tables.filter((tb) => matchesFilter(tb.database, tb.table));
            snapshot = {
              ...snapshot,
              tables,
              catalogVersion: versionOf(tables),
            };
          }
          return finishPull(
            snapshot,
            [],
            `Parsed DDL ${basename(ddlFlag)} (${snapshot.tables.length} table(s), ${snapshot.dictionaries.length} dictionary(ies))`,
            "",
            emitUnchanged,
          );
        }

        if (icebergRestFlag) {
          const envVar = strFlag(flags, "env");
          let token = strFlag(flags, "token");
          if (envVar) {
            const val = process.env[envVar];
            if (!val) fail("E-UNBOUND", `Environment variable ${JSON.stringify(envVar)} is not set or empty for --iceberg-rest.`);
            token = val;
          }
          const namespaces = multiStrFlag(multiFlags, "namespace")
            .flatMap((raw) => raw.split(",").map((s) => s.trim()).filter(Boolean));
          const dbList = dbListFromFlags(multiFlags);
          if (dbList && dbList.length > 1) {
            fail("E-TYPE", "chdf pull --iceberg-rest accepts a single --db override, not multiple databases.");
          }
          const warehouse = strFlag(flags, "warehouse");
          const prefix = strFlag(flags, "prefix");
          const snapshot = await pullIcebergRestCatalog({
            url: icebergRestFlag,
            ...(warehouse !== undefined ? { warehouse } : {}),
            ...(prefix !== undefined ? { prefix } : {}),
            ...(token !== undefined ? { token } : {}),
            ...(namespaces.length > 0 ? { namespaces } : {}),
            ...(dbList?.[0] ? { database: dbList[0] } : {}),
            pulledAt,
          });
          return finishPull(
            snapshot,
            [],
            `Pulled Iceberg REST catalog (${snapshot.tables.length} table(s))`,
            "",
            emitUnchanged,
          );
        }

        if (fileFlag) {
          if (flags["exclude"] !== undefined) fail("E-TYPE", "chdf pull --exclude applies to server/local pulls, not --file.");
          if (flags["named-collection"] !== undefined || flags["nosign"] === true) {
            fail("E-TYPE", "chdf pull --named-collection and --nosign apply to remote sources, not --file.");
          }
          if (flags["profile"] === true || flags["profile-rows"] !== undefined) {
            fail("E-TYPE", "chdf pull --profile and --profile-rows apply to server/local catalog pulls, not --file.", {
              suggestion: 'Run "chdf describe --file <path>" to profile a local data file.',
            });
          }
          if (flags["no-stats"] === true) fail("E-TYPE", "chdf pull --no-stats applies to server/local table statistics, not --file.");
          if (flags["overlay"] === true) fail("E-TYPE", "chdf pull --overlay requires a file path.");
          const overlayPath = strFlag(flags, "overlay");
          const overlay = overlayPath ? parseOverlay(readFileSync(resolve(overlayPath), "utf8")) : undefined;
          const dbList = dbListFromFlags(multiFlags);
          if (dbList && dbList.length > 1) {
            fail("E-TYPE", "chdf pull --file accepts a single --db name, not multiple databases.");
          }
          const tableValues = multiStrFlag(multiFlags, "table").flatMap((raw) => raw.split(",").map((s) => s.trim()).filter(Boolean));
          if (tableValues.length > 1) {
            fail("E-TYPE", "chdf pull --file accepts a single --table name, not multiple tables.");
          }
          const { descriptor, defaultTable, fileFormat } = fileSourceFromFlags(flags);
          const dbName = dbList?.[0] ?? envDatabaseList()?.[0] ?? "local";
          const tableName = tableValues[0] ?? defaultTable;

          const runFallback = (reasonWarning?: string) => {
            const snapshot = snapshotFromLocalFile(fileFlag, {
              database: dbName,
              table: tableName,
              ...(fileFormat ? { format: fileFormat } : {}),
              ...(strFlag(flags, "compression") ? { compression: strFlag(flags, "compression")! } : {}),
              pulledAt,
              ...(overlay ? { overlay } : {}),
            });
            return finishPull(
              snapshot,
              reasonWarning ? [reasonWarning] : [],
              `Pulled 1 file source (${dbName}.${tableName}, offline inference)`,
              "",
              emitUnchanged,
            );
          };

          if (local && io.disableChdb) {
            return runFallback();
          }

          const auth = await authFromFlags(flags, io);
          let conn: Connection | undefined;
          try {
            conn = local
              ? await connectLocal({ path: chdbPath })
              : await connect({ url: url!, ...(auth ? { auth } : {}) });
            const rawSnapshot = await snapshotFromSource(conn, descriptor, {
              database: dbName,
              table: tableName,
              pulledAt,
            });
            const snapshot = overlay ? applySourceOverlay(rawSnapshot, overlay) : rawSnapshot;
            return finishPull(
              snapshot,
              [],
              `Pulled 1 file source (${dbName}.${tableName})`,
              "",
              emitUnchanged,
            );
          } catch (err) {
            if (local && isChdbUnavailable(err) && !strFlag(flags, "sqlite-table")) {
              return runFallback(`Note: chdb is not installed; inferred schema for ${basename(fileFlag)} in pure TypeScript.`);
            }
            throw err;
          } finally {
            if (conn) await conn.disconnect();
          }
        }

        if (remoteSource) {
          if (flags["exclude"] !== undefined) fail("E-TYPE", `chdf pull --exclude applies to server/local pulls, not --${remoteSource.flagName}.`);
          if (flags["sqlite-table"] !== undefined) fail("E-TYPE", `chdf pull --sqlite-table cannot be combined with --${remoteSource.flagName}.`);
          if (flags["profile"] === true || flags["profile-rows"] !== undefined) {
            fail("E-TYPE", `chdf pull --profile and --profile-rows apply to server/local catalog pulls, not --${remoteSource.flagName}.`);
          }
          if (flags["no-stats"] === true) fail("E-TYPE", `chdf pull --no-stats applies to server/local table statistics, not --${remoteSource.flagName}.`);
          if (flags["overlay"] === true) fail("E-TYPE", "chdf pull --overlay requires a file path.");
          const overlayPath = strFlag(flags, "overlay");
          const overlay = overlayPath ? parseOverlay(readFileSync(resolve(overlayPath), "utf8")) : undefined;
          const dbList = dbListFromFlags(multiFlags);
          if (dbList && dbList.length > 1) {
            fail("E-TYPE", `chdf pull --${remoteSource.flagName} accepts a single --db name, not multiple databases.`);
          }
          const tableValues = multiStrFlag(multiFlags, "table").flatMap((raw) => raw.split(",").map((s) => s.trim()).filter(Boolean));
          if (tableValues.length > 1) {
            fail("E-TYPE", `chdf pull --${remoteSource.flagName} accepts a single --table name, not multiple tables.`);
          }
          const dbName = dbList?.[0] ?? envDatabaseList()?.[0] ?? "remote";
          const tableName = tableValues[0] ?? remoteSource.defaultTable;
          const auth = await authFromFlags(flags, io);
          let conn: Connection | undefined;
          try {
            conn = local
              ? await connectLocal({ path: chdbPath })
              : await connect({ url: url!, ...(auth ? { auth } : {}) });
            const rawSnapshot = await snapshotFromSource(conn, remoteSource.descriptor, {
              database: dbName,
              table: tableName,
              pulledAt,
            });
            const snapshot = overlay ? applySourceOverlay(rawSnapshot, overlay) : rawSnapshot;
            const warnings = remoteSource.descriptor.advisory ? [remoteSource.descriptor.advisory] : [];
            return finishPull(
              snapshot,
              warnings,
              `Pulled 1 remote source (${dbName}.${tableName} from ${remoteSource.flagName})`,
              "",
              emitUnchanged,
            );
          } catch (err) {
            if (local && isChdbUnavailable(err)) {
              fail("E-CAPABILITY", `Inspecting --${remoteSource.flagName} requires either a ClickHouse server (--url <url>) or optional peer dependency "chdb".`, {
                suggestion: "Pass --url <clickhouse-url> (or set CHDF_URL) or run `npm install chdb`.",
                cause: err,
              });
            }
            throw err;
          } finally {
            if (conn) await conn.disconnect();
          }
        }

        const profile = flags["profile"] === true;
        const auth = await authFromFlags(flags, io);
        const { snapshot, warnings } = await pullServerSnapshot({ flags, multiFlags, url, local, chdbPath, auth });
        const profiledNote = profile ? `, profiled ${snapshot.observations?.length ?? 0} column(s)` : "";
        return finishPull(
          snapshot,
          warnings,
          `Pulled ${snapshot.tables.length} table(s) and ${snapshot.dictionaries.length} dictionary(ies)`,
          profiledNote,
          emitUnchanged,
        );
      };

      if (watchMs === undefined) {
        return (await executePullOnce(true)).code;
      }

      const ac = io.signal ? undefined : new AbortController();
      const signal = io.signal ?? ac!.signal;
      const onSig = (): void => ac?.abort();
      if (ac) {
        process.once("SIGINT", onSig);
        process.once("SIGTERM", onSig);
      }
      try {
        await executePullOnce(true);
        while (!signal.aborted) {
          await sleepWithSignal(watchMs, signal);
          if (signal.aborted) break;
          try {
            await executePullOnce(false);
          } catch (err) {
            io.stderr(`chdf pull --watch error: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return 0;
      } finally {
        if (ac) {
          process.off("SIGINT", onSig);
          process.off("SIGTERM", onSig);
        }
      }
    }

    if (cmd === "diff") {
      const aPath = positional[0];
      const bPath = positional[1];
      if (!aPath || !bPath) {
        fail("E-TYPE", "chdf diff requires two snapshot paths: chdf diff <a.json> <b.json>.");
      }
      if (positional.length > 2) {
        fail("E-TYPE", `chdf diff takes exactly two snapshot paths (got unexpected ${JSON.stringify(positional[2])}).`);
      }
      const snapA = JSON.parse(readFileSync(resolve(aPath), "utf8")) as CatalogSnapshot;
      const snapB = JSON.parse(readFileSync(resolve(bPath), "utf8")) as CatalogSnapshot;
      const diff = diffCatalogs(snapA, snapB);
      const failOnDiff = flags["fail-on-diff"] === true;
      if (flags["json"] === true) {
        io.stdout(JSON.stringify(diff, jsonReplacer, 2));
      } else {
        io.stdout(formatCatalogDiff(diff));
      }
      return diff.hasBreaking || (failOnDiff && diff.hasDiff) ? 1 : 0;
    }

    if (cmd === "seal") {
      const entryPath = positional[0];
      if (!entryPath) fail("E-TYPE", "chdf seal requires a query module path: chdf seal <module> --target <target>.");
      const rawTargets = multiStrFlag(multiFlags, "target")
        .flatMap((raw) => raw.split(","))
        .map((s) => s.trim())
        .filter(Boolean);
      const targetList: SealTarget[] = [];
      const seenTargets = new Set<string>();
      for (const item of rawTargets) {
        if (!seenTargets.has(item)) {
          seenTargets.add(item);
          targetList.push(item as SealTarget);
        }
      }
      if (!targetList.length) fail("E-TYPE", "chdf seal requires --target <handlers|endpoints|views|direct|mv|static>.");
      const sealTypeName = strFlag(flags, "type-name");
      if (sealTypeName !== undefined && !isValidTsTypeName(sealTypeName)) {
        fail("E-TYPE", `Invalid --type-name ${JSON.stringify(sealTypeName)}; must be a valid non-reserved TypeScript identifier.`);
      }

      const signKeyEnv = strFlag(flags, "sign-key-env");
      const signEdEnv = strFlag(flags, "sign-ed25519-env");
      const rawSignAlg = strFlag(flags, "sign-algorithm");
      const signKeyId = strFlag(flags, "sign-key-id");
      if (signKeyEnv !== undefined && signEdEnv !== undefined) {
        fail("E-TYPE", "chdf seal accepts either --sign-key-env or --sign-ed25519-env, not both.");
      }
      if (rawSignAlg !== undefined && rawSignAlg !== "hmac-sha256" && rawSignAlg !== "ed25519") {
        fail("E-TYPE", `chdf seal --sign-algorithm must be "hmac-sha256" or "ed25519", got ${JSON.stringify(rawSignAlg)}.`);
      }
      if (signEdEnv !== undefined && rawSignAlg === "hmac-sha256") {
        fail("E-TYPE", 'chdf seal --sign-ed25519-env cannot be combined with --sign-algorithm "hmac-sha256".');
      }
      const signAlg: "hmac-sha256" | "ed25519" | undefined =
        signEdEnv !== undefined ? "ed25519" : rawSignAlg ?? (signKeyEnv !== undefined ? "hmac-sha256" : undefined);
      if (signAlg !== undefined && signKeyEnv === undefined && signEdEnv === undefined) {
        fail("E-TYPE", `chdf seal --sign-algorithm ${signAlg} requires --sign-key-env <VAR> or --sign-ed25519-env <VAR>.`);
      }
      if (signKeyId !== undefined && signKeyEnv === undefined && signEdEnv === undefined) {
        fail("E-TYPE", "chdf seal --sign-key-id requires --sign-key-env <VAR> or --sign-ed25519-env <VAR>.");
      }

      let hmacSignKey: string | undefined;
      let edPrivateKey: CryptoKey | undefined;
      const envVar = signEdEnv ?? signKeyEnv;
      if (envVar !== undefined) {
        const val = process.env[envVar];
        if (!val) {
          fail("E-TYPE", `chdf seal --${signEdEnv !== undefined ? "sign-ed25519-env" : "sign-key-env"} ${JSON.stringify(envVar)} is unset or empty.`);
        }
        if (signAlg === "ed25519") {
          edPrivateKey = await importEd25519PrivateKeyCli(val);
        } else {
          hmacSignKey = val;
        }
      }

      const resolvedSnap = resolveCliSnapshot(flags);
      const snapshot = resolvedSnap ? loadCliSnapshot(resolvedSnap) : undefined;
      const { queries, parameterOptions } = await loadQueryModule(entryPath);
      const formatFlag = strFlag(flags, "format") as "row_binary" | "arrow" | "negotiated" | undefined;
      const staticFormatFlag = strFlag(flags, "static-format") as "json" | "arrow" | undefined;
      if (staticFormatFlag !== undefined && staticFormatFlag !== "json" && staticFormatFlag !== "arrow") {
        fail("E-TYPE", `chdf seal --static-format must be "json" or "arrow", got ${JSON.stringify(staticFormatFlag)}.`);
      }
      const staticDataFlag = strFlag(flags, "static-data");
      let staticData: Record<string, readonly Readonly<Record<string, unknown>>[] | Table | Uint8Array> | undefined;
      const staticTarget = resolveConnectionTarget(flags, process.env, { ignoreEnv: true });
      if (staticDataFlag) {
        const parsedData = JSON.parse(readFileSync(resolve(staticDataFlag), "utf8")) as unknown;
        if (!parsedData || typeof parsedData !== "object" || Array.isArray(parsedData)) {
          fail("E-TYPE", `chdf seal --static-data expects ${JSON.stringify(staticDataFlag)} to be a JSON object keyed by query alias.`);
        }
        staticData = parsedData as Record<string, readonly Readonly<Record<string, unknown>>[]>;
      } else if (targetList.includes("static") && staticTarget.mode !== "none") {
        const auth = await authFromFlags(flags, io);
        const conn =
          staticTarget.mode === "local"
            ? await connectLocal({ path: staticTarget.path })
            : await connect({ url: staticTarget.url!, ...(auth ? { auth } : {}) });
        try {
          const cat = snapshot ? catalog(snapshot) : conn;
          staticData = {};
          for (const [alias, qItem] of Object.entries(queries)) {
            const frame = typeof qItem === "function" ? qItem(cat as never) : qItem;
            if (!isFrame(frame)) continue;
            const compiled = frame.sql();
            if (compiled.unbound.length > 0) continue;
            const tbl = await (frame instanceof Fr ? conn.attach(frame as never) : conn.frame((frame as { toIR(): unknown }).toIR() as never)).collect();
            staticData[alias] = staticFormatFlag === "arrow" ? tbl : (tbl.toSerializableRows({ bigintAsString: "always" }) as readonly Readonly<Record<string, unknown>>[]);
          }
        } finally {
          await conn.disconnect().catch(() => {});
        }
      }
      const rawServerParams = multiStrFlag(multiFlags, "server-param");
      const serverParams = rawServerParams
        .flatMap((raw) => raw.split(","))
        .map((s) => s.trim())
        .filter(Boolean);
      if (rawServerParams.length > 0 && serverParams.length === 0) {
        fail("E-TYPE", "chdf seal --server-param requires at least one non-empty parameter name.");
      }
      const stripGovernance = flags["strip-governance"] === true;
      const output = seal(queries, {
        ...(targetList.length === 1 ? { target: targetList[0] } : { targets: targetList }),
        ...(snapshot ? { snapshot } : {}),
        ...(parameterOptions ? { parameterOptions } : {}),
        ...(serverParams.length ? { serverParams } : {}),
        ...(strFlag(flags, "view-db") ? { viewDatabase: strFlag(flags, "view-db")! } : {}),
        ...(strFlag(flags, "view-definer") ? { viewDefiner: strFlag(flags, "view-definer")! } : {}),
        ...(strFlag(flags, "reader-role") ? { readerRole: strFlag(flags, "reader-role")! } : {}),
        ...(strFlag(flags, "mv-db") ? { mvDatabase: strFlag(flags, "mv-db")! } : {}),
        ...(strFlag(flags, "now") ? { now: strFlag(flags, "now")! } : {}),
        ...(flags["allow-raw"] === true ? { allowRaw: true } : {}),
        ...(flags["allow-unsafe-static-keys"] === true ? { allowUnsafeStaticKeys: true } : {}),
        ...(flags["public-origin"] === true ? { publicOrigin: true } : {}),
        ...(flags["acknowledge-count-disclosure"] === true ? { acknowledgeCountDisclosure: true } : {}),
        ...(flags["require-causal"] === true ? { requireCausal: true } : {}),
        ...(flags["no-assumptions"] === true ? { noAssumptions: true } : {}),
        ...(flags["fail-on-advisory"] === true ? { failOnAdvisory: true } : {}),
        ...(formatFlag ? { format: formatFlag } : {}),
        ...(staticData !== undefined ? { staticData } : {}),
        ...(staticFormatFlag !== undefined ? { staticFormat: staticFormatFlag } : {}),
        ...(stripGovernance ? { stripGovernance: true } : {}),
        ...(hmacSignKey !== undefined ? { signKey: hmacSignKey } : {}),
        ...(hmacSignKey !== undefined && signKeyId !== undefined ? { signKeyId } : {}),
      });
      const outDir = resolve(strFlag(flags, "out") ?? "sealed");
      mkdirSync(outDir, { recursive: true });
      const writeSigFile = (path: string, sig: { readonly alg: string; readonly keyId?: string; readonly sig: string }): void => {
        const canonicalSig = {
          alg: sig.alg,
          ...(sig.keyId !== undefined ? { keyId: sig.keyId } : {}),
          sig: sig.sig,
        };
        writeFileSync(path, `${JSON.stringify(canonicalSig, null, 2)}\n`, "utf8");
      };

      const manifestPath = resolve(outDir, "manifest.json");
      writeFileSync(manifestPath, `${JSON.stringify(output.manifest, null, 2)}\n`, "utf8");
      const written = [manifestPath];
      if (output.artifacts) {
        for (const [fileName, content] of Object.entries(output.artifacts)) {
          const p = resolve(outDir, fileName);
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, content, "utf8");
          written.push(p);
          if (fileName.endsWith(".arrow.b64")) {
            const rawArrowPath = resolve(outDir, fileName.slice(0, -4));
            writeFileSync(rawArrowPath, Buffer.from(content, "base64"));
            written.push(rawArrowPath);
          }
        }
      } else {
        const singleTarget = targetList[0]!;
        const artifactFile =
          singleTarget === "handlers"
            ? "handlers.xml"
            : singleTarget === "endpoints"
              ? "endpoints.json"
              : singleTarget === "views"
                ? "views.sql"
                : singleTarget === "static"
                  ? "static-bundle.json"
                  : "direct.sql";
        const artifactPath = resolve(outDir, artifactFile);
        writeFileSync(artifactPath, output.serverArtifact, "utf8");
        written.push(artifactPath);
      }
      if (output.governance) {
        const governancePath = resolve(outDir, "governance.json");
        writeFileSync(governancePath, `${JSON.stringify(output.governance, null, 2)}\n`, "utf8");
        written.push(governancePath);
      }
      let primarySig = output.signature;
      if (edPrivateKey !== undefined) {
        primarySig = await signManifestAsync(output.manifest, {
          alg: "ed25519",
          privateKey: edPrivateKey,
          ...(signKeyId !== undefined ? { keyId: signKeyId } : {}),
        });
      }
      if (primarySig) {
        const sigPath = resolve(outDir, "manifest.sig");
        writeSigFile(sigPath, primarySig);
        written.push(sigPath);
      }
      let endpointsSig = output.endpointsSignature;
      if (output.endpoints && edPrivateKey !== undefined) {
        endpointsSig = await signManifestAsync(output.endpoints, {
          alg: "ed25519",
          privateKey: edPrivateKey,
          ...(signKeyId !== undefined ? { keyId: signKeyId } : {}),
        });
      }
      if (endpointsSig) {
        const epSigPath = resolve(outDir, "endpoints.sig");
        writeSigFile(epSigPath, endpointsSig);
        written.push(epSigPath);
      }
      if (output.outputs && Object.keys(output.outputs).length > 1) {
        for (const [tgt, tOut] of Object.entries(output.outputs)) {
          if (!tOut) continue;
          const mPath = resolve(outDir, `manifest.${tgt}.json`);
          writeFileSync(mPath, `${JSON.stringify(tOut.manifest, null, 2)}\n`, "utf8");
          written.push(mPath);
          if (tOut.governance) {
            const gPath = resolve(outDir, `governance.${tgt}.json`);
            writeFileSync(gPath, `${JSON.stringify(tOut.governance, null, 2)}\n`, "utf8");
            written.push(gPath);
          }
          let tSig = tOut.signature;
          if (edPrivateKey !== undefined) {
            tSig =
              tOut.manifest === output.manifest && primarySig
                ? primarySig
                : await signManifestAsync(tOut.manifest, {
                    alg: "ed25519",
                    privateKey: edPrivateKey,
                    ...(signKeyId !== undefined ? { keyId: signKeyId } : {}),
                  });
          }
          if (tSig) {
            const sPath = resolve(outDir, `manifest.${tgt}.sig`);
            writeSigFile(sPath, tSig);
            written.push(sPath);
          }
        }
      }

      const typesPath = strFlag(flags, "types");
      if (typesPath) {
        const resolvedTypes = resolve(typesPath);
        mkdirSync(dirname(resolvedTypes), { recursive: true });
        writeFileSync(
          resolvedTypes,
          sealedTypesOf(
            output.manifest,
            strFlag(flags, "type-name") ?? "SealedQueries",
            strFlag(flags, "contracts") ?? "@chdf/chdf",
            { docs: flags["no-docs"] !== true },
          ),
          "utf8",
        );
        written.push(resolvedTypes);
      }

      const prunePath = strFlag(flags, "prune");
      let dead: readonly string[] | undefined;
      if (prunePath) {
        let deployed: unknown;
        try {
          deployed = JSON.parse(readFileSync(resolve(prunePath), "utf8"));
        } catch (err) {
          fail("E-TYPE", `chdf seal --prune could not read JSON array from ${JSON.stringify(prunePath)}: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!Array.isArray(deployed) || deployed.some((h) => typeof h !== "string")) {
          fail("E-TYPE", `chdf seal --prune expects ${JSON.stringify(prunePath)} to contain a JSON array of hash strings.`);
        }
        const manifests = output.outputs
          ? Object.values(output.outputs).flatMap((o) => (o ? [o.manifest] : []))
          : [output.manifest];
        dead = pruneHashes(manifests.length ? manifests : [output.manifest], deployed);
      }
      const skippedByTarget: Record<string, readonly { readonly alias: string; readonly reason: string }[]> = {};
      if (output.outputs) {
        for (const [tgt, tOut] of Object.entries(output.outputs)) {
          if (tOut?.skipped?.length) skippedByTarget[tgt] = tOut.skipped;
        }
      }
      if (flags["json"] === true) {
        io.stdout(
          JSON.stringify(
            {
              ok: true,
              targets: targetList,
              queries: output.manifest.queries.length,
              ...(snapshot?.catalogVersion ? { catalogVersion: snapshot.catalogVersion } : {}),
              files: written,
              warnings: output.warnings,
              ...(Object.keys(skippedByTarget).length ? { skipped: skippedByTarget } : {}),
              ...(dead !== undefined ? { pruned: dead } : {}),
            },
            jsonReplacer,
            2,
          ),
        );
      } else {
        for (const w of output.warnings) io.stderr(`WARNING: ${w}`);
        io.stdout(`Sealed ${output.manifest.queries.length} query(ies) [${targetList.join(",")}] -> ${written.join(", ")}`);
        if (dead !== undefined) {
          io.stdout(dead.length ? `Unreferenced hashes to prune (${dead.length}):\n${dead.join("\n")}` : "No unreferenced hashes to prune.");
        }
      }
      return 0;
    }

    if (cmd === "check") {
      const entryPath = positional[0];
      if (!entryPath) fail("E-TYPE", "chdf check requires a query module path: chdf check <module>.");
      const resolvedSnap = resolveCliSnapshot(flags);
      const loadedSnap = resolvedSnap ? loadCliSnapshot(resolvedSnap) : undefined;
      const cat = loadedSnap ? (catalog(loadedSnap) as Catalog) : undefined;
      const now = strFlag(flags, "now");
      const requireCausal = flags["require-causal"] === true;
      const noAssumptions = flags["no-assumptions"] === true;
      const failOnAdvisory = flags["fail-on-advisory"] === true;
      const asJson = flags["json"] === true;
      const { queries } = await loadQueryModule(entryPath);
      let ok = 0;
      let failed = 0;
      const results: Record<string, unknown>[] = [];
      for (const alias of Object.keys(queries).sort()) {
        try {
          const raw = queries[alias]!;
          const frame =
            typeof raw === "function"
              ? cat
                ? await (raw as (c: Catalog) => unknown)(cat)
                : fail("E-TYPE", `${alias} requires --snapshot (or CHDF_SNAPSHOT / ./catalog.json)`)
              : raw;
          if (!isFrame(frame)) fail("E-TYPE", `${alias} is not a Frame.`);
          const compiled = frame.sql(now ? { now } : {});
          const advice = frame.advise();
          const ledger = frame.ledger();
          if (requireCausal) {
            const { options: causalOpts } = causalCheckOptions(ledger, frame.info().fields);
            const cert = frame.checkCausal(causalOpts);
            if (!cert.ok) {
              const why = cert.violations[0]?.reason ?? `plan contains ${cert.opaque.length} opaque node(s)`;
              fail("E-LAW", `Failed --require-causal: ${why}`);
            }
          }
          if (noAssumptions) {
            const bad = ledger.entries.filter((e) => e.verdict === "assumed" || e.verdict === "opaque");
            if (bad.length > 0) {
              fail("E-LAW", `Failed --no-assumptions (${bad.length} assumed/opaque ledger entry(ies)): ${bad[0]!.what}`);
            }
          }
          if (failOnAdvisory && advice.length > 0) {
            fail("E-LAW", `Failed --fail-on-advisory (${advice.length} advisory(ies): ${advice.map((a) => a.code).join(", ")}).`);
          }
          if (asJson) {
            results.push({
              alias,
              ok: true,
              planHash: compiled.planHash,
              unbound: compiled.unbound.length,
              advisories: advice.map((a) => ({ code: a.code, message: a.message })),
            });
          } else {
            const codes = advice.length ? ` [${advice.map((a) => a.code).join(", ")}]` : "";
            io.stdout(`ok   ${alias}  plan=${compiled.planHash.slice(0, 12)}  params=${compiled.unbound.length}  advisories=${advice.length}${codes}`);
          }
          ok++;
        } catch (err) {
          if (asJson) {
            results.push({
              alias,
              ok: false,
              ...(err instanceof ChdfError ? { code: err.code } : {}),
              error: err instanceof Error ? err.message : String(err),
            });
          } else {
            io.stderr(`FAIL ${alias}: ${err instanceof Error ? err.message : String(err)}`);
          }
          failed++;
        }
      }
      if (asJson) {
        io.stdout(JSON.stringify({ ok, failed, queries: results }, jsonReplacer, 2));
      } else {
        io.stdout(`Checked ${ok + failed} query(ies): ${ok} ok, ${failed} failed.`);
      }
      return failed ? 1 : 0;
    }

    if (cmd === "head") {
      const fileFlag = strFlag(flags, "file");
      const target = resolveConnectionTarget(flags, process.env, { ignoreEnv: Boolean(fileFlag) });
      const local = target.mode === "local" || (Boolean(fileFlag) && target.mode === "none");
      const url = target.mode === "remote" ? target.url : undefined;
      if (!local && !url && !fileFlag) {
        fail("E-TYPE", "chdf head requires --url <url> (or CHDF_URL), --local, or --file <path>.");
      }
      const tableArg = strFlag(flags, "table") ?? positional[0];
      if (!fileFlag && !tableArg) {
        fail("E-TYPE", "chdf head requires --table <db.table> (or positional <db.table>), or --file <path>.");
      }
      const limit = parseNonNegIntFlag(flags, "limit", 20, "head");
      const maxColWidth = Math.max(4, parseNonNegIntFlag(flags, "max-width", 48, "head"));
      const columns = columnsFromFlags(multiFlags);
      const auth = await authFromFlags(flags, io);
      const inferredDb = tableArg?.includes(".") ? [tableArg.slice(0, tableArg.indexOf("."))] : undefined;
      const databases = dbListFromFlags(multiFlags) ?? inferredDb ?? envDatabaseList();
      const defaultDb = databases?.[0];
      const resolvedSnap = !fileFlag ? resolveCliSnapshot(flags, { allowAuto: !target.explicit }) : undefined;
      const loadedSnap = resolvedSnap ? loadCliSnapshot(resolvedSnap) : undefined;
      const snap =
        loadedSnap && (resolvedSnap!.source !== "auto" || (tableArg !== undefined && snapshotContainsTable(loadedSnap, tableArg, defaultDb)))
          ? loadedSnap
          : undefined;
      let conn;
      if (snap) {
        conn = await openSnapshotConnection(snap, local, target.path, url, auth);
      } else if (local) {
        conn = await connectLocal({ path: target.path, ...(databases?.length ? { databases } : {}) });
      } else {
        conn = await connect({ url: url!, ...(auth ? { auth } : {}), ...(databases?.length ? { databases } : {}) });
      }
      try {
        let frame: { select(...names: string[]): unknown; head(n?: number): Promise<Table> };
        if (fileFlag) {
          const { descriptor } = fileSourceFromFlags(flags);
          frame = (await openSource(conn, descriptor)) as unknown as typeof frame;
        } else {
          const { handle } = resolveTableTarget(
            conn.db as unknown as Record<string, Record<string, unknown>>,
            tableArg!,
            defaultDb,
          );
          frame = handle as typeof frame;
        }
        if (columns?.length) frame = frame.select(...columns) as typeof frame;
        const table = await frame.head(limit);
        io.stdout(formatTableOutput(table, flags, maxColWidth));
        return 0;
      } finally {
        await conn.disconnect();
      }
    }

    if (cmd === "run") {
      const entryPath = positional[0];
      if (!entryPath) fail("E-TYPE", "chdf run requires a module path: chdf run <module> [exportName].");
      const wantedName = strFlag(flags, "export") ?? positional[1];
      const hasExplicitLimit = flags["limit"] !== undefined;
      const limit = parseNonNegIntFlag(flags, "limit", 20, "run");
      const fileFlag = strFlag(flags, "file");
      const rawFormatFlag = strFlag(flags, "format")?.toLowerCase();
      const normalizedRunFormat = rawFormatFlag === "arrowstream" ? "arrow" : rawFormatFlag;
      if (
        normalizedRunFormat !== undefined &&
        normalizedRunFormat !== "table" &&
        normalizedRunFormat !== "json" &&
        normalizedRunFormat !== "ndjson" &&
        normalizedRunFormat !== "csv" &&
        normalizedRunFormat !== "tsv" &&
        normalizedRunFormat !== "markdown" &&
        normalizedRunFormat !== "arrow"
      ) {
        fail("E-TYPE", `chdf run --format must be "table", "json", "ndjson", "csv", "tsv", "markdown", or "arrow", got ${JSON.stringify(rawFormatFlag)}.`);
      }
      const boolFormat =
        flags["arrow"] === true ? "arrow"
          : flags["json"] === true ? "json"
            : flags["csv"] === true ? "csv"
              : flags["ndjson"] === true ? "ndjson"
                : undefined;
      if (boolFormat && normalizedRunFormat && boolFormat !== normalizedRunFormat) {
        fail("E-TYPE", `Cannot combine --${boolFormat} with --format ${rawFormatFlag}.`);
      }
      const runOutFmt = boolFormat ?? normalizedRunFormat ?? "table";
      const isArrowOutput = runOutFmt === "arrow";
      const isStructuredOutput = runOutFmt !== "table" && runOutFmt !== "markdown";
      const applyLimit = hasExplicitLimit || !isStructuredOutput;
      const maxColWidth = Math.max(4, parseNonNegIntFlag(flags, "max-width", 48, "run"));
      const nowFlag = strFlag(flags, "now");
      const dryRun = flags["sql"] === true || flags["dry-run"] === true;
      const emitRunOutput = (table: Table): void => {
        if (isArrowOutput) {
          writeArrowOutput(table, io);
          return;
        }
        io.stdout(formatTableOutput(table, flags, maxColWidth, runOutFmt));
      };
      const mod = await importUserModule(entryPath);

      let target: unknown;
      let chosenName = wantedName;
      if (wantedName) {
        if (!Object.hasOwn(mod, wantedName)) {
          const available = Object.keys(mod).filter((k) => k !== "parameterOptions").join(", ");
          fail("E-NAME", `Export ${JSON.stringify(wantedName)} was not found in ${entryPath}.`, available ? { suggestion: `Available exports: ${available}` } : {});
        }
        target = mod[wantedName];
      } else {
        const isRunnable = (v: unknown): boolean =>
          isTableLike(v) || isLocalFrameLike(v) || isFrame(v) || typeof v === "function";
        for (const [k, v] of Object.entries(mod)) {
          if (k === "parameterOptions" || k === "default") continue;
          if (isRunnable(v)) {
            chosenName = k;
            target = v;
            break;
          }
        }
        if (target === undefined && Object.hasOwn(mod, "default") && isRunnable(mod["default"])) {
          chosenName = "default";
          target = mod["default"];
        }
        if (target === undefined) {
          fail("E-TYPE", `Module ${entryPath} exported no Frame, LocalFrame, or Table to run.`);
        }
      }

      if (isTableLike(target)) {
        if (dryRun) fail("E-TYPE", `Export ${JSON.stringify(chosenName ?? "value")} is a Table, not a Frame, so --sql/--dry-run cannot compile SQL.`);
        const table = applyLimit && target.numRows > limit ? toLocal(target).head(limit) : target;
        emitRunOutput(table);
        return 0;
      }

      if (isLocalFrameLike(target)) {
        if (dryRun) fail("E-TYPE", `Export ${JSON.stringify(chosenName ?? "value")} is a LocalFrame, not a ClickHouse Frame, so --sql/--dry-run cannot compile SQL.`);
        const table = applyLimit ? target.head(limit) : target.collect();
        emitRunOutput(table);
        return 0;
      }

      const connTarget = resolveConnectionTarget(flags, process.env, { ignoreEnv: Boolean(fileFlag) });
      const url = connTarget.mode === "remote" ? connTarget.url : undefined;
      const explicitLocal = (connTarget.mode === "local" && connTarget.explicit) || (Boolean(fileFlag) && connTarget.mode !== "remote");
      const explicitRemote = connTarget.mode === "remote" && connTarget.explicit;
      const useLocal = connTarget.mode === "local" || (Boolean(fileFlag) && connTarget.mode === "none");
      const explicitOrEnvSnap = !fileFlag ? resolveCliSnapshot(flags, { allowAuto: false }) : undefined;
      const autoSnap =
        !fileFlag && !explicitOrEnvSnap && !explicitRemote && !explicitLocal
          ? resolveCliSnapshot(flags, { allowEnv: false, allowAuto: true })
          : undefined;
      const connSnap = explicitOrEnvSnap ? loadCliSnapshot(explicitOrEnvSnap) : undefined;
      const factorySnap = connSnap ?? (autoSnap && (dryRun || (!url && !useLocal)) ? loadCliSnapshot(autoSnap) : undefined);
      const auth = await authFromFlags(flags, io);
      const databases = dbListFromFlags(multiFlags) ?? envDatabaseList();
      const nowClock = nowFlag ? { now: () => nowFlag } : {};

      const openConn = async () => {
        if (!useLocal && !url) {
          fail("E-OFFLINE", `Export ${JSON.stringify(chosenName ?? "query")} is offline and needs a ClickHouse connection.`, {
            suggestion: "Pass --url <url> (or set CHDF_URL), --local, or --file <path> to execute against embedded chdb.",
          });
        }
        if (connSnap) {
          return openSnapshotConnection(connSnap, useLocal, connTarget.path, url, auth, nowClock);
        }
        return useLocal
          ? connectLocal({ path: connTarget.path, ...(databases?.length ? { databases } : {}), ...nowClock } as never)
          : connect({ url: url!, ...(auth ? { auth } : {}), ...(databases?.length ? { databases } : {}) }, undefined, nowClock);
      };

      let conn: Awaited<ReturnType<typeof openConn>> | undefined;
      try {
        let frameObj: unknown = target;
        if (typeof frameObj === "function") {
          if (fileFlag) {
            conn = await openConn();
            const { descriptor } = fileSourceFromFlags(flags, { allowLegacyFormat: false });
            const fileFrame = await openSource(conn, descriptor);
            frameObj = await (frameObj as (f: unknown, c: unknown) => unknown)(fileFrame, conn);
          } else if (factorySnap && !explicitRemote && !explicitLocal) {
            frameObj = await (frameObj as (c: Catalog) => unknown)(catalog(factorySnap) as Catalog);
          } else {
            conn = await openConn();
            frameObj = await (frameObj as (c: unknown) => unknown)(conn);
          }
        }
        if (!isFrame(frameObj)) {
          if (isTableLike(frameObj)) {
            if (dryRun) fail("E-TYPE", `Export ${JSON.stringify(chosenName ?? "value")} produced a Table, not a Frame, so --sql/--dry-run cannot compile SQL.`);
            const table = applyLimit && frameObj.numRows > limit ? toLocal(frameObj).head(limit) : frameObj;
            emitRunOutput(table);
            return 0;
          }
          if (isLocalFrameLike(frameObj)) {
            if (dryRun) fail("E-TYPE", `Export ${JSON.stringify(chosenName ?? "value")} produced a LocalFrame, not a ClickHouse Frame, so --sql/--dry-run cannot compile SQL.`);
            emitRunOutput(applyLimit ? frameObj.head(limit) : frameObj.collect());
            return 0;
          }
          fail("E-TYPE", `Export ${JSON.stringify(chosenName ?? "query")} did not produce a Frame, LocalFrame, or Table.`);
        }

        let runnable: {
          bind(v: Record<string, unknown>): unknown;
          sql(o?: { readonly now?: string }): CompiledQuery;
          head(n?: number): Promise<Table>;
          collect(): Promise<Table>;
        } = frameObj as unknown as {
          bind(v: Record<string, unknown>): unknown;
          sql(o?: { readonly now?: string }): CompiledQuery;
          head(n?: number): Promise<Table>;
          collect(): Promise<Table>;
        };
        const boundParams = params.length ? parseParamEntries(params, runnable.sql(nowFlag ? { now: nowFlag } : {}).unbound) : undefined;
        if (boundParams) runnable = runnable.bind(boundParams) as typeof runnable;

        if (dryRun) {
          const compiled = runnable.sql(nowFlag ? { now: nowFlag } : {});
          if (runOutFmt === "json") {
            io.stdout(
              JSON.stringify(
                {
                  planHash: compiled.planHash,
                  sql: compiled.sql,
                  params: compiled.params,
                  unbound: compiled.unbound,
                  settings: compiled.settings,
                },
                jsonReplacer,
                2,
              ),
            );
          } else {
            const lines = [compiled.sql];
            if (compiled.params.length > 0) {
              lines.push(`-- params: ${JSON.stringify(Object.fromEntries(compiled.params.map((p) => [p.name, p.value])), jsonReplacer)}`);
            }
            if (compiled.unbound.length > 0) {
              lines.push(`-- unbound: ${compiled.unbound.map((u) => `${u.name}:${u.type}`).join(", ")}`);
            }
            io.stdout(lines.join("\n"));
          }
          return 0;
        }

        const attachRunnable = (activeConn: Awaited<ReturnType<typeof openConn>>): typeof runnable => {
          if (runnable instanceof Fr) return activeConn.attach(runnable as never) as unknown as typeof runnable;
          const rebuilt = (activeConn as unknown as { frame(plan: unknown): typeof runnable }).frame(
            (runnable as unknown as { toIR(): unknown }).toIR(),
          );
          return boundParams ? (rebuilt.bind(boundParams) as typeof runnable) : rebuilt;
        };

        const runRows = (targetFrame: typeof runnable): Promise<Table> =>
          applyLimit ? targetFrame.head(limit) : targetFrame.collect();

        let table: Table;
        if (conn || explicitRemote || explicitLocal) {
          if (!conn) conn = await openConn();
          const attached = attachRunnable(conn);
          table = await runRows(attached);
        } else {
          let targetRunnable = runnable;
          if (nowFlag) {
            const nowNs = BigInt(canonical(nowFlag, t.DateTime64(9, "UTC").rt, "chdf run --now") as string);
            if (targetRunnable instanceof Fr) {
              const frozen = freezeRelativeTime(targetRunnable.node, snapNowNs(nowNs, targetRunnable));
              if (frozen !== targetRunnable.node) {
                targetRunnable = frameFromNode(frozen, targetRunnable) as unknown as typeof runnable;
              }
            }
          }
          try {
            table = await runRows(targetRunnable);
          } catch (err) {
            if (err instanceof ChdfError && (err.code === "E-OFFLINE" || err.code === "E-DETACHED")) {
              conn = await openConn();
              const attached = attachRunnable(conn);
              table = await runRows(attached);
            } else {
              throw err;
            }
          }
        }
        emitRunOutput(table);
        return 0;
      } finally {
        if (conn) await conn.disconnect();
      }
    }

    if (cmd === "explain") {
      const entryPath = positional[0];
      if (!entryPath) fail("E-TYPE", "chdf explain requires a module path: chdf explain <module> [exportName].");
      const wantedName = strFlag(flags, "export") ?? positional[1];
      const rawMode = (strFlag(flags, "mode") ?? "plan").toLowerCase();
      if (rawMode !== "plan" && rawMode !== "pipeline" && rawMode !== "ast" && rawMode !== "syntax" && rawMode !== "estimate") {
        fail("E-TYPE", `chdf explain --mode must be "plan", "pipeline", "ast", "syntax", or "estimate", got ${JSON.stringify(rawMode)}.`);
      }
      const mode = rawMode;
      const indexes = flags["indexes"] === true;
      if (indexes && mode !== "plan") {
        fail("E-TYPE", 'chdf explain --indexes is only supported with --mode plan.');
      }
      const nowFlag = strFlag(flags, "now");
      const fileFlag = strFlag(flags, "file");
      const asJson = flags["json"] === true;
      const mod = await importUserModule(entryPath);

      let target: unknown;
      let chosenName = wantedName;
      if (wantedName) {
        if (!Object.hasOwn(mod, wantedName)) {
          const available = Object.keys(mod).filter((k) => k !== "parameterOptions").join(", ");
          fail("E-NAME", `Export ${JSON.stringify(wantedName)} was not found in ${entryPath}.`, available ? { suggestion: `Available exports: ${available}` } : {});
        }
        target = mod[wantedName];
      } else {
        const isExplainable = (v: unknown): boolean => isFrame(v) || typeof v === "function";
        for (const [k, v] of Object.entries(mod)) {
          if (k === "parameterOptions" || k === "default") continue;
          if (isExplainable(v)) {
            chosenName = k;
            target = v;
            break;
          }
        }
        if (target === undefined && Object.hasOwn(mod, "default") && isExplainable(mod["default"])) {
          chosenName = "default";
          target = mod["default"];
        }
        if (target === undefined) {
          fail("E-TYPE", `Module ${entryPath} exported no Frame to explain.`);
        }
      }

      const connTarget = resolveConnectionTarget(flags, process.env, { ignoreEnv: Boolean(fileFlag) });
      const url = connTarget.mode === "remote" ? connTarget.url : undefined;
      const explicitLocal = (connTarget.mode === "local" && connTarget.explicit) || (Boolean(fileFlag) && connTarget.mode !== "remote");
      const explicitRemote = connTarget.mode === "remote" && connTarget.explicit;
      const useLocal = connTarget.mode === "local" || (Boolean(fileFlag) && connTarget.mode === "none");
      const explicitOrEnvSnap = !fileFlag ? resolveCliSnapshot(flags, { allowAuto: false }) : undefined;
      const autoSnap =
        !fileFlag && !explicitOrEnvSnap && !explicitRemote && !explicitLocal
          ? resolveCliSnapshot(flags, { allowEnv: false, allowAuto: true })
          : undefined;
      const connSnap = explicitOrEnvSnap ? loadCliSnapshot(explicitOrEnvSnap) : undefined;
      const factorySnap = connSnap ?? (autoSnap && (mode === "pipeline" || mode === "ast" || mode === "syntax" || (!url && !useLocal)) ? loadCliSnapshot(autoSnap) : undefined);
      const auth = await authFromFlags(flags, io);
      const databases = dbListFromFlags(multiFlags) ?? envDatabaseList();
      const nowClock = nowFlag ? { now: () => nowFlag } : {};

      const openConn = async () => {
        if (!useLocal && !url) {
          fail("E-OFFLINE", `chdf explain needs a ClickHouse connection to run EXPLAIN.`, {
            suggestion: "Pass --url <url> (or set CHDF_URL), --local, or --file <path> to explain against embedded chdb.",
          });
        }
        if (connSnap) {
          return openSnapshotConnection(connSnap, useLocal, connTarget.path, url, auth, nowClock);
        }
        return useLocal
          ? connectLocal({ path: connTarget.path, ...(databases?.length ? { databases } : {}), ...nowClock } as never)
          : connect({ url: url!, ...(auth ? { auth } : {}), ...(databases?.length ? { databases } : {}) }, undefined, nowClock);
      };

      let conn: Awaited<ReturnType<typeof openConn>> | undefined;
      try {
        let frameObj: unknown = target;
        if (typeof frameObj === "function") {
          if (fileFlag) {
            conn = await openConn();
            const { descriptor } = fileSourceFromFlags(flags);
            const fileFrame = await openSource(conn, descriptor);
            frameObj = await (frameObj as (f: unknown, c: unknown) => unknown)(fileFrame, conn);
          } else if (factorySnap && !explicitRemote && !explicitLocal) {
            frameObj = await (frameObj as (c: Catalog) => unknown)(catalog(factorySnap) as Catalog);
          } else {
            conn = await openConn();
            frameObj = await (frameObj as (c: unknown) => unknown)(conn);
          }
        }
        if (!isFrame(frameObj)) {
          fail("E-TYPE", `Export ${JSON.stringify(chosenName ?? "query")} did not produce a ClickHouse Frame to explain.`);
        }

        let explainable = frameObj as unknown as {
          bind(v: Record<string, unknown>): unknown;
          sql(o?: { readonly now?: string }): CompiledQuery;
          explain(o?: { readonly indexes?: boolean }): Promise<string>;
          estimate(): Promise<{ readonly rows: bigint; readonly marks: bigint; readonly parts: number; readonly unknown: readonly string[] }>;
        };
        const boundParams = params.length ? parseParamEntries(params, explainable.sql(nowFlag ? { now: nowFlag } : {}).unbound) : undefined;
        if (boundParams) explainable = explainable.bind(boundParams) as typeof explainable;
        let compiled = explainable.sql(nowFlag ? { now: nowFlag } : {});
        const missingReq = compiled.unbound.filter((p) => p.required);
        if (missingReq.length) {
          fail(
            "E-UNBOUND",
            `Required parameter${missingReq.length > 1 ? "s" : ""} not bound: ${missingReq.map((p) => p.name).join(", ")} (S26).`,
          );
        }
        let allBoundParams = boundParams;
        const unboundOpt = compiled.unbound.filter((p) => !p.required);
        if (unboundOpt.length) {
          const omit: Record<string, undefined> = {};
          for (const p of unboundOpt) omit[p.name] = undefined;
          explainable = explainable.bind(omit) as typeof explainable;
          allBoundParams = boundParams ? { ...boundParams, ...omit } : omit;
          compiled = explainable.sql(nowFlag ? { now: nowFlag } : {});
        }

        if (mode === "pipeline" || mode === "ast" || mode === "syntax") {
          const existingTransport =
            (conn ? connectionTransport(conn) : undefined) ??
            (!explicitRemote && !explicitLocal ? frameTransport(explainable) : undefined);
          let ownedTransport: Transport | undefined;
          let transport: Transport;
          if (existingTransport) {
            transport = existingTransport;
          } else {
            if (!useLocal && !url) {
              fail("E-OFFLINE", `chdf explain --mode ${mode} needs a ClickHouse connection.`, {
                suggestion: "Pass --url <url> (or set CHDF_URL), --local, or --file <path>.",
              });
            }
            ownedTransport = useLocal
              ? createChdbTransport({ path: connTarget.path })
              : createDirectTransport({ url: url!, ...(auth ? { auth } : {}) });
            transport = ownedTransport;
          }
          try {
            const resolvedCompiled =
              compiled.relative.length > 0
                ? explainable.sql({ now: nowFlag ?? new Date().toISOString() })
                : compiled;
            const explainSql = `EXPLAIN ${mode.toUpperCase()} ${resolvedCompiled.sql}`;
            const rows = await queryTextRows(transport, explainSql, resolvedCompiled.params, resolvedCompiled.settings);
            const lines = rows.map((row) => {
              const firstKey = Object.keys(row)[0];
              return firstKey !== undefined ? (row[firstKey] ?? "") : "";
            });
            const output = lines.join("\n");
            if (asJson) {
              io.stdout(JSON.stringify({ mode, planHash: resolvedCompiled.planHash, sql: resolvedCompiled.sql, output, lines }, jsonReplacer, 2));
            } else {
              io.stdout(output);
            }
            return 0;
          } finally {
            if (ownedTransport && "close" in ownedTransport && typeof ownedTransport.close === "function") {
              await ownedTransport.close();
            }
          }
        }

        const attachExplainable = (activeConn: Awaited<ReturnType<typeof openConn>>): typeof explainable => {
          if (explainable instanceof Fr) return activeConn.attach(explainable as never) as unknown as typeof explainable;
          const rebuilt = (activeConn as unknown as { frame(plan: unknown): typeof explainable }).frame(
            (explainable as unknown as { toIR(): unknown }).toIR(),
          );
          return allBoundParams ? (rebuilt.bind(allBoundParams) as typeof explainable) : rebuilt;
        };

        const runExplainTarget = async <R>(fn: (f: typeof explainable) => Promise<R>): Promise<R> => {
          if (conn || explicitRemote || explicitLocal) {
            if (!conn) conn = await openConn();
            return fn(attachExplainable(conn));
          }
          let targetExplainable = explainable;
          if (nowFlag) {
            const nowNs = BigInt(canonical(nowFlag, t.DateTime64(9, "UTC").rt, "chdf explain --now") as string);
            if (targetExplainable instanceof Fr) {
              const frozen = freezeRelativeTime(targetExplainable.node, snapNowNs(nowNs, targetExplainable));
              if (frozen !== targetExplainable.node) {
                targetExplainable = frameFromNode(frozen, targetExplainable) as unknown as typeof explainable;
              }
            }
          }
          try {
            return await fn(targetExplainable);
          } catch (err) {
            if (err instanceof ChdfError && (err.code === "E-OFFLINE" || err.code === "E-DETACHED")) {
              conn = await openConn();
              return fn(attachExplainable(conn));
            }
            throw err;
          }
        };

        if (mode === "estimate") {
          const est = await runExplainTarget((f) => f.estimate());
          if (asJson) {
            io.stdout(JSON.stringify({ mode, planHash: compiled.planHash, sql: compiled.sql, estimate: est }, jsonReplacer, 2));
          } else {
            const lines = [
              `rows: ${formatHumanCount(est.rows)}`,
              `marks: ${formatHumanCount(est.marks)}`,
              `parts: ${est.parts}`,
            ];
            if (est.unknown.length) lines.push(`unknown: ${est.unknown.join(", ")}`);
            io.stdout(lines.join("\n"));
          }
          return 0;
        }

        const planText = await runExplainTarget((f) => f.explain(indexes ? { indexes: true } : undefined));
        if (asJson) {
          io.stdout(
            JSON.stringify(
              { mode, indexes, planHash: compiled.planHash, sql: compiled.sql, output: planText, lines: planText.split("\n") },
              jsonReplacer,
              2,
            ),
          );
        } else {
          io.stdout(planText);
        }
        return 0;
      } finally {
        if (conn) await conn.disconnect();
      }
    }

    if (cmd === "top") {
      if (positional.length > 0) {
        fail("E-TYPE", `chdf top does not take positional arguments (got ${JSON.stringify(positional[0])}).`, {
          suggestion: `Run "chdf top --help" to see supported options.`,
        });
      }
      const windowVal = strFlag(flags, "window") ?? "1h";
      const limit = parseNonNegIntFlag(flags, "limit", 20, "top");
      if (limit < 1) fail("E-TYPE", "chdf top --limit must be a positive integer.");
      const by = strFlag(flags, "by") ?? "hash";
      if (by !== "hash" && by !== "chdf" && by !== "user") {
        fail("E-TYPE", `chdf top --by must be "hash", "chdf", or "user", got ${JSON.stringify(by)}.`);
      }
      const chdfOnly = flags["chdf-only"] === true;
      const sealedMode = flags["sealed"] === true;
      if (sealedMode && (flags["by"] !== undefined || flags["chdf-only"] !== undefined)) {
        fail(
          "E-TYPE",
          "chdf top --sealed cannot be combined with --by or --chdf-only (sealed mode always filters to sealed chdf traffic grouped by (queryId, hash)).",
          { suggestion: "Omit --by and --chdf-only when using --sealed, or omit --sealed to group system.query_log by hash, chdf, or user." },
        );
      }
      const target = resolveConnectionTarget(flags);
      if (target.mode === "none") fail("E-TYPE", "chdf top requires --url <url> (or CHDF_URL) or --local.");
      const maxColWidth = Math.max(4, parseNonNegIntFlag(flags, "max-width", 48, "top"));
      const explicitTable = strFlag(flags, "table");
      const tableArg = explicitTable ?? "system.query_log";
      const targetDb = tableArg.includes(".")
        ? tableArg.slice(0, tableArg.indexOf("."))
        : explicitTable
          ? undefined
          : "system";
      const auth = await authFromFlags(flags, io);
      const conn =
        target.mode === "local"
          ? await connectLocal({ path: target.path, ...(targetDb ? { databases: [targetDb] } : {}) })
          : await connect({ url: target.url!, ...(auth ? { auth } : {}), ...(targetDb ? { databases: [targetDb] } : {}) });
      try {
        if (sealedMode) {
          const stats = await sealedQueryStats(conn, {
            window: windowVal as FixedDurationInput,
            limit,
            table: tableArg,
            initialOnly: explicitTable ? false : true,
          });
          if (flags["json"] === true) {
            io.stdout(JSON.stringify(stats, jsonReplacer, 2));
          } else if (stats.rows.length === 0) {
            io.stdout(`No sealed queries found in ${tableArg} for window=${windowVal}.`);
          } else {
            const headers = ["queryId", "hash", "requests", "rps", "p50_ms", "p95_ms", "p99_ms", "read_rows", "read_bytes", "errors"];
            const rows = stats.rows.map((r) => [
              r.queryId.slice(0, maxColWidth),
              r.hash.slice(0, 12),
              String(r.requests),
              r.rps.toFixed(4),
              r.p50Ms.toFixed(1),
              r.p95Ms.toFixed(1),
              r.p99Ms.toFixed(1),
              String(r.totalReadRows),
              String(r.totalReadBytes),
              String(r.errors),
            ]);
            io.stdout(formatAlignedTable(headers, rows));
          }
          return 0;
        }
        const transform = queryLogSummary({
          window: windowVal as FixedDurationInput,
          by,
          chdfOnly,
          limit,
        });
        let handle: unknown;
        try {
          handle = resolveTableTarget(conn.db as unknown as Record<string, Record<string, unknown>>, tableArg).handle;
        } catch {
          fail("E-NAME", `Table ${JSON.stringify(tableArg)} was not found on this ClickHouse instance.`, {
            suggestion:
              tableArg === "system.query_log"
                ? "Enable system.query_log on ClickHouse server or pass --table <db.table>."
                : "Verify the database and table name passed to --table.",
          });
        }
        const table = await (handle as { pipe(fn: unknown): { collect(): Promise<Table> } }).pipe(transform).collect();
        io.stdout(
          flags["json"] === true
            ? toJson(table, { pretty: true })
            : table.numRows > 0
              ? formatTablePreview(table as never, { maxRows: table.numRows, maxColWidth })
              : `No queries found in ${tableArg} for window=${windowVal}.`,
        );
        return 0;
      } finally {
        await conn.disconnect();
      }
    }

    if (cmd === "audit") {
      if (positional.length > 0) {
        fail("E-TYPE", `chdf audit does not take positional arguments (got ${JSON.stringify(positional[0])}).`, {
          suggestion: `Run "chdf audit --help" to see supported options.`,
        });
      }
      const target = resolveConnectionTarget(flags);
      if (target.mode === "none") fail("E-TYPE", "chdf audit requires --url <url> (or CHDF_URL) or --local.");
      const database = strFlag(flags, "database") ?? strFlag(flags, "db") ?? envDatabaseList()?.[0];
      const warnParts = parseNonNegIntFlag(flags, "warn-parts", 300, "audit");
      if (warnParts < 1) fail("E-TYPE", "chdf audit --warn-parts must be a positive integer.");
      const limit = parseNonNegIntFlag(flags, "limit", 20, "audit");
      if (limit < 1) fail("E-TYPE", "chdf audit --limit must be a positive integer.");
      const maxColWidth = Math.max(4, parseNonNegIntFlag(flags, "max-width", 48, "audit"));
      const partsFn = partHealth({
        ...(database ? { database } : {}),
        warnParts,
        limit,
      });
      const mutsFn = stuckMutations({
        ...(database ? { database } : {}),
        limit,
      });
      const auth = await authFromFlags(flags, io);
      const conn =
        target.mode === "local"
          ? await connectLocal({ path: target.path, databases: ["system"] })
          : await connect({ url: target.url!, ...(auth ? { auth } : {}), databases: ["system"] });
      try {
        const systemDb = (conn.db as unknown as Record<string, Record<string, unknown>>)["system"] ?? {};
        const partsHandle = systemDb["parts"];
        if (!partsHandle) {
          fail("E-NAME", "Table system.parts was not found on this ClickHouse instance.");
        }
        const partsTable = await (partsHandle as { pipe(fn: unknown): { collect(): Promise<Table> } }).pipe(partsFn).collect();
        let mutationsTable: Table | undefined;
        const mutHandle = systemDb["mutations"];
        if (mutHandle) {
          try {
            mutationsTable = await (mutHandle as { pipe(fn: unknown): { collect(): Promise<Table> } }).pipe(mutsFn).collect();
          } catch (err) {
            const denied =
              err instanceof ChdfError &&
              err.code === "E-SERVER" &&
              (err.server?.code === 497 || /ACCESS_DENIED|Not enough privileges/i.test(err.message));
            if (!denied) throw err;
          }
        }
        let partExplosionTables = 0;
        const warnCol = partsTable.columns.some((c) => c.name === "part_explosion_warning")
          ? partsTable.col("part_explosion_warning")
          : undefined;
        if (warnCol) {
          for (let i = 0; i < partsTable.numRows; i++) {
            if (warnCol.get(i) === true) partExplosionTables++;
          }
        }
        const stuckMutationCount = mutationsTable?.numRows ?? 0;

        if (flags["json"] === true) {
          io.stdout(
            JSON.stringify(
              {
                parts: JSON.parse(toJson(partsTable)),
                mutations: mutationsTable ? JSON.parse(toJson(mutationsTable)) : [],
                warnings: {
                  warnParts,
                  partExplosionTables,
                  stuckMutations: stuckMutationCount,
                },
              },
              jsonReplacer,
              2,
            ),
          );
          return 0;
        }

        const sections: string[] = [];
        sections.push(
          `Part Health (${partsTable.numRows} table(s), ${partExplosionTables} warning(s) >= ${warnParts} active parts)`,
        );
        sections.push(
          partsTable.numRows > 0
            ? formatTablePreview(partsTable as never, { maxRows: partsTable.numRows, maxColWidth })
            : "(no active MergeTree parts)",
        );
        sections.push("");
        sections.push(`Stuck Mutations (${stuckMutationCount} active)`);
        sections.push(
          mutationsTable && mutationsTable.numRows > 0
            ? formatTablePreview(mutationsTable as never, { maxRows: mutationsTable.numRows, maxColWidth })
            : "(none)",
        );
        io.stdout(sections.join("\n"));
        return 0;
      } finally {
        await conn.disconnect();
      }
    }

    if (cmd === "query" || cmd === "repl") {
      const fileFlag = strFlag(flags, "file");
      const nowFlag = cmd === "query" ? strFlag(flags, "now") : undefined;
      const nowClock = nowFlag ? { now: () => nowFlag } : {};

      // Validate query output format upfront so `--format sql` with `--catalog` can stay offline
      // and invalid `--format` fails before opening connections.
      let outFmt = "table";
      if (cmd === "query") {
        const rawFmt = strFlag(flags, "format")?.toLowerCase();
        const normalizedFmt = rawFmt === "arrowstream" ? "arrow" : rawFmt;
        if (
          normalizedFmt !== undefined &&
          normalizedFmt !== "table" &&
          normalizedFmt !== "markdown" &&
          normalizedFmt !== "csv" &&
          normalizedFmt !== "tsv" &&
          normalizedFmt !== "json" &&
          normalizedFmt !== "ndjson" &&
          normalizedFmt !== "arrow" &&
          normalizedFmt !== "sql"
        ) {
          fail("E-TYPE", `chdf query --format must be "table", "markdown", "csv", "tsv", "json", "ndjson", "arrow", or "sql", got ${JSON.stringify(rawFmt)}.`);
        }
        const boolFmt =
          flags["sql"] === true ? "sql"
            : flags["arrow"] === true ? "arrow"
              : flags["json"] === true ? "json"
                : flags["csv"] === true ? "csv"
                  : flags["ndjson"] === true ? "ndjson"
                    : undefined;
        if (boolFmt && normalizedFmt && boolFmt !== normalizedFmt) {
          fail("E-TYPE", `Cannot combine --${boolFmt} with --format ${rawFmt}.`);
        }
        outFmt = boolFmt ?? normalizedFmt ?? "table";
      }

      const target = resolveConnectionTarget(flags, process.env, { ignoreEnv: Boolean(fileFlag) });
      const catalogFlag = strFlag(flags, "catalog") ?? strFlag(flags, "snapshot");
      const resolvedSnap = catalogFlag
        ? { path: catalogFlag, source: "flag" as const }
        : !fileFlag
          ? resolveCliSnapshot(flags, { allowAuto: target.mode === "none" })
          : undefined;
      const snap = resolvedSnap ? loadCliSnapshot(resolvedSnap) : undefined;
      const databases = dbListFromFlags(multiFlags) ?? envDatabaseList();
      const auth = await authFromFlags(flags, io);

      let conn: Connection | undefined;
      let cat: Catalog | undefined;
      let loadedTable: Table | undefined;
      let loadedFrame: unknown;

      const makeBindings = (): Record<string, unknown> => {
        const col = (name: string): Ex => new Ex(Object.freeze({ kind: "col", name: ident(name) }), "row", ANY, false);
        const bindings: Record<string, unknown> = {
          t,
          col,
          cols,
          lit,
          param,
          geo,
          law,
          dictGet,
          subquery,
          externalTable,
          fromRows,
          fromCsv,
          fromTsv,
          fromJson,
          fromNdjson,
          fromArrow,
          toLocal,
          toCsv,
          toTsv,
          toJson,
          toNdjson,
          formatSql,
          count,
          asc,
          desc,
          when,
          coalesce,
          greatest,
          least,
          ago,
          agoDate,
          now,
          all,
          any,
          concat,
          concatWs,
          nthValue,
          windowFunnel,
          window,
          rowNumber: (opts?: unknown) => ranking("rowNumber", opts),
          rank: (opts?: unknown) => ranking("rank", opts),
          denseRank: (opts?: unknown) => ranking("denseRank", opts),
          ntile: (n: unknown, opts?: unknown) => ranking("ntile", opts, n),
          percentRank: (opts?: unknown) => ranking("percentRank", opts),
          cumeDist: (opts?: unknown) => ranking("cumeDist", opts),
          tableRef,
          catalog,
        };
        if (conn) {
          bindings["conn"] = conn;
          bindings["cat"] = conn;
          bindings["db"] = conn.db;
        } else if (cat) {
          bindings["cat"] = cat;
          bindings["db"] = cat.db;
        }
        if (loadedTable) {
          bindings["table"] = loadedTable;
          bindings["df"] = loadedFrame ?? toLocal(loadedTable);
        } else if (loadedFrame) {
          bindings["df"] = loadedFrame;
          bindings["table"] = loadedFrame;
        }
        return bindings;
      };

      const isCompiledQueryLike = (v: unknown): v is CompiledQuery =>
        v !== null && typeof v === "object" && typeof (v as CompiledQuery).sql === "string" && Array.isArray((v as CompiledQuery).params);

      const formatValue = (v: unknown): string => {
        if (v === undefined) return "undefined";
        if (v === null) return "null";
        if (typeof v === "string") return v;
        if (typeof v === "bigint") return `${v}n`;
        if (isTableLike(v)) return formatTablePreview(v as never, { maxRows: 20 });
        if (isCompiledQueryLike(v)) return formatSql(v.sql, { params: v.params });
        if (typeof v === "object" && INSPECT in v && typeof (v as Record<symbol, unknown>)[INSPECT] === "function") {
          return String((v as Record<symbol, () => unknown>)[INSPECT]!());
        }
        if (typeof v === "object") {
          try {
            return JSON.stringify(v, jsonReplacer, 2);
          } catch {
            return String(v);
          }
        }
        return String(v);
      };

      const evalCode = async (rawCode: string, ctx: ReturnType<typeof createContext>): Promise<unknown> => {
        const trimmed = rawCode.trim();
        if (!trimmed) return undefined;
        const declMatch = /^(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([\s\S]+?);?$/.exec(trimmed);
        if (declMatch) {
          const [, name, rhs] = declMatch;
          const wrapped = /\bawait\b/.test(rhs!)
            ? `(async () => { const __v = (${rhs}); globalThis[${JSON.stringify(name)}] = __v; return __v; })()`
            : `(globalThis[${JSON.stringify(name)}] = (${rhs}))`;
          return await runInContext(wrapped, ctx, { filename: "chdf-repl" });
        }
        const stripped = trimmed.endsWith(";") ? trimmed.slice(0, -1) : trimmed;
        const wrapped = /\bawait\b/.test(stripped)
          ? `(async () => { return (${stripped}); })()`
          : `(${stripped})`;
        return await runInContext(wrapped, ctx, { filename: "chdf-repl" });
      };

      const openTargetConn = async (): Promise<Connection> => {
        if (snap) {
          return openSnapshotConnection(snap, target.mode === "local", target.path, target.url, auth, nowClock);
        }
        if (target.mode === "local") {
          return (await connectLocal({
            path: target.path,
            ...(databases?.length ? { databases } : {}),
            ...nowClock,
          } as never)) as unknown as Connection;
        }
        return connect(
          { url: target.url!, ...(auth ? { auth } : {}), ...(databases?.length ? { databases } : {}) },
          undefined,
          nowClock,
        );
      };

      try {
        if (fileFlag) {
          const inputFileFormat = strFlag(flags, "file-format") ?? (cmd === "repl" ? strFlag(flags, "format") : undefined);
          const detected = detectFileFormat(resolve(fileFlag));
          const effectiveFmt = inputFileFormat ?? detected.format;
          const comp = strFlag(flags, "compression")?.toLowerCase() ?? detected.compression;
          const isParquet = effectiveFmt === "Parquet" || effectiveFmt === "ParquetMetadata" || /\.(parquet|pqt)$/i.test(fileFlag);
          const isPureTsFormat =
            !effectiveFmt ||
            effectiveFmt === "Arrow" ||
            effectiveFmt === "ArrowStream" ||
            effectiveFmt === "CSV" ||
            effectiveFmt === "CSVWithNames" ||
            effectiveFmt === "TabSeparated" ||
            effectiveFmt === "TabSeparatedWithNames" ||
            effectiveFmt === "JSONEachRow" ||
            effectiveFmt === "NDJSON";
          const needsEngine =
            target.mode === "remote" ||
            target.explicit ||
            isParquet ||
            !isPureTsFormat ||
            (cmd === "query" && outFmt === "sql") ||
            Boolean(comp && comp !== "none") ||
            Boolean(strFlag(flags, "sqlite-table"));
          if (needsEngine) {
            conn =
              target.mode === "remote"
                ? await connect({ url: target.url!, ...(auth ? { auth } : {}), ...(databases?.length ? { databases } : {}) }, undefined, nowClock)
                : ((await connectLocal({ path: target.path, ...(databases?.length ? { databases } : {}), ...nowClock } as never)) as unknown as Connection);
            const { descriptor } = fileSourceFromFlags(flags, { allowLegacyFormat: cmd === "repl" });
            loadedFrame = await openSource(conn, descriptor);
          } else {
            loadedTable = loadLocalFileTable(fileFlag, {
              ...(inputFileFormat ? { format: inputFileFormat } : {}),
              ...(strFlag(flags, "compression") ? { compression: strFlag(flags, "compression")! } : {}),
            }).table;
            loadedFrame = toLocal(loadedTable);
          }
        } else if (target.mode !== "none" && !(cmd === "query" && outFmt === "sql" && !target.explicit && snap)) {
          conn = await openTargetConn();
        } else if (snap) {
          cat = catalog(snap) as Catalog;
        }

        if (cmd === "repl") {
          const input = io.input ?? process.stdin;
          const output = io.output ?? process.stdout;
          const ctx = createContext(makeBindings());
          const rl = createInterface({
            input,
            output,
            prompt: "chdf> ",
            terminal: Boolean((output as { isTTY?: boolean }).isTTY),
          });
          const writeOut = (text: string): void => {
            if (io.output) io.output.write(`${text}\n`);
            else io.stdout(text);
          };
          writeOut(`chdf ${COMPILER_VERSION} REPL — type .help for commands, .exit to quit.`);
          const lines: string[] = [];
          await new Promise<void>((resolveDone) => {
            let processing = Promise.resolve();
            let closed = false;
            let exited = false;
            const prompt = (): void => { if (!closed) rl.prompt(); };
            prompt();
            rl.on("line", (line) => {
              processing = processing.then(async () => {
                if (exited) return;
                const trimmed = line.trim();
                if (!trimmed) {
                  prompt();
                  return;
                }
                if (trimmed === ".exit" || trimmed === ".quit") {
                  exited = true;
                  closed = true;
                  rl.close();
                  return;
                }
                if (trimmed === ".help") {
                  writeOut([
                    "Preloaded: t, col, lit, param, cols, geo, law, dictGet, subquery, externalTable, fromRows, fromCsv, toLocal, formatSql, count, asc, desc, when, coalesce, tableRef, catalog",
                    ...(conn || cat ? ["Catalog/connection: cat, db" + (conn ? ", conn" : "")] : []),
                    ...(loadedFrame ? ["File bindings: table, df"] : []),
                    "Dot commands: .help, .tables, .sql <expr>, .exit",
                  ].join("\n"));
                  prompt();
                  return;
                }
                if (trimmed === ".tables") {
                  const active = conn ?? cat;
                  if (active) {
                    writeOut(active.info().text);
                  } else if (loadedTable) {
                    writeOut(`df (${loadedTable.numRows} rows × ${loadedTable.columns.length} cols)`);
                  } else {
                    writeOut("(no catalog or file loaded; pass --catalog, --file, --url, or --local)");
                  }
                  prompt();
                  return;
                }
                if (trimmed.startsWith(".sql ")) {
                  try {
                    const res = await evalCode(trimmed.slice(5), ctx);
                    if (isFrame(res)) {
                      const compiled = (res as unknown as { sql(): CompiledQuery }).sql();
                      writeOut(formatSql(compiled.sql, { params: compiled.params }));
                    } else if (isCompiledQueryLike(res)) {
                      writeOut(formatSql(res.sql, { params: res.params }));
                    } else {
                      writeOut(formatValue(res));
                    }
                  } catch (err) {
                    io.stderr(err instanceof Error ? err.message : String(err));
                  }
                  prompt();
                  return;
                }
                lines.push(line);
                try {
                  const res = await evalCode(lines.join("\n"), ctx);
                  lines.length = 0;
                  if (res !== undefined) writeOut(formatValue(res));
                } catch (err) {
                  lines.length = 0;
                  io.stderr(err instanceof Error ? err.message : String(err));
                }
                prompt();
              });
            });
            rl.on("close", () => {
              closed = true;
              void processing.then(() => resolveDone());
            });
          });
          return 0;
        }

        // ---- chdf query ----
        const hasExplicitLimit = flags["limit"] !== undefined;
        const limit = parseNonNegIntFlag(flags, "limit", 20, "query");
        const applyLimit = hasExplicitLimit || outFmt === "table" || outFmt === "markdown";
        const maxColWidth = Math.max(4, parseNonNegIntFlag(flags, "max-width", 48, "query"));

        const emitQueryTable = (table: Table): void => {
          if (outFmt === "arrow") {
            writeArrowOutput(table, io);
            return;
          }
          io.stdout(formatTableOutput(table, flags, maxColWidth, outFmt));
        };

        let firstArg = positional[0];
        if (!firstArg || firstArg === "-") {
          const stdinText = io.readStdin ? await io.readStdin() : "";
          firstArg = stdinText.trim();
        }
        if (!firstArg) fail("E-TYPE", "chdf query requires a query expression or module path.");

        let result: unknown;
        const resolvedMod = resolve(firstArg);
        if (/\.(?:[cm]?ts|[cm]?js)$/i.test(firstArg) && existsSync(resolvedMod)) {
          const mod = await importUserModule(firstArg);
          const wantedName = positional[1];
          if (wantedName) {
            if (!Object.hasOwn(mod, wantedName)) fail("E-NAME", `Export ${JSON.stringify(wantedName)} not found in ${firstArg}.`);
            result = mod[wantedName];
          } else {
            result = Object.hasOwn(mod, "default") ? mod["default"] : Object.values(mod)[0];
          }
          if (typeof result === "function") {
            result = await (result as (...a: unknown[]) => unknown)(loadedFrame ?? conn ?? cat);
          }
        } else {
          const ctx = createContext(makeBindings());
          result = await evalCode(firstArg, ctx);
          if (typeof result === "function") {
            result = await (result as (...a: unknown[]) => unknown)(loadedFrame ?? conn ?? cat);
          }
        }

        if (isFrame(result)) {
          let f = result as unknown as {
            bind(v: Record<string, unknown>): unknown;
            sql(o?: { readonly now?: string }): CompiledQuery;
            head(n?: number): Promise<Table>;
            collect(): Promise<Table>;
          };
          const boundParams = params.length
            ? parseParamEntries(params, f.sql(nowFlag ? { now: nowFlag } : {}).unbound)
            : undefined;
          if (boundParams) {
            f = f.bind(boundParams) as typeof f;
          }
          if (outFmt === "sql") {
            const compiled = f.sql(nowFlag ? { now: nowFlag } : {});
            io.stdout(formatSql(compiled.sql, { params: compiled.params }));
            return 0;
          }

          const applyNowFreeze = (frameVal: typeof f): typeof f => {
            if (!nowFlag || !(frameVal instanceof Fr)) return frameVal;
            const nowNs = BigInt(canonical(nowFlag, t.DateTime64(9, "UTC").rt, "chdf query --now") as string);
            const frozen = freezeRelativeTime(frameVal.node, snapNowNs(nowNs, frameVal));
            return frozen !== frameVal.node ? (frameFromNode(frozen, frameVal) as unknown as typeof f) : frameVal;
          };

          const attachQueryFrame = (activeConn: Connection, frameVal: typeof f): typeof f => {
            if (frameVal instanceof Fr) {
              return applyNowFreeze(activeConn.attach(frameVal as never) as unknown as typeof f);
            }
            const compiledBefore = frameVal.sql(nowFlag ? { now: nowFlag } : {});
            let rebuilt = (activeConn as unknown as { frame(plan: unknown): typeof f }).frame(
              (frameVal as unknown as { toIR(): unknown }).toIR(),
            );
            const toBind: Record<string, unknown> = {};
            for (const p of compiledBefore.params) {
              if (!p.name.startsWith("_chdf_set_")) toBind[p.name] = p.value;
            }
            if (boundParams) Object.assign(toBind, boundParams);
            if (Object.keys(toBind).length > 0) {
              rebuilt = rebuilt.bind(toBind) as typeof f;
            }
            return applyNowFreeze(rebuilt);
          };

          let activeFrame = applyNowFreeze(f);
          if (activeFrame instanceof Fr && !execOf(activeFrame) && (conn || target.mode !== "none")) {
            if (!conn) conn = await openTargetConn();
            activeFrame = attachQueryFrame(conn, activeFrame);
          }
          try {
            const table = applyLimit ? await activeFrame.head(limit) : await activeFrame.collect();
            emitQueryTable(table);
            return 0;
          } catch (err) {
            if (err instanceof ChdfError && (err.code === "E-OFFLINE" || err.code === "E-DETACHED") && (conn || target.mode !== "none")) {
              if (!conn) conn = await openTargetConn();
              activeFrame = attachQueryFrame(conn, activeFrame);
              const table = applyLimit ? await activeFrame.head(limit) : await activeFrame.collect();
              emitQueryTable(table);
              return 0;
            }
            throw err;
          }
        }

        if (isLocalFrameLike(result)) {
          if (outFmt === "sql") fail("E-TYPE", "LocalFrame does not compile SQL; pass a ClickHouse Frame or choose --format table|markdown|csv|tsv|json|ndjson|arrow.");
          const table = applyLimit ? result.head(limit) : result.collect();
          emitQueryTable(table);
          return 0;
        }

        if (isTableLike(result)) {
          if (outFmt === "sql") fail("E-TYPE", "Table does not compile SQL; pass a ClickHouse Frame or choose --format table|markdown|csv|tsv|json|ndjson|arrow.");
          const table = applyLimit && result.numRows > limit ? toLocal(result).head(limit) : result;
          emitQueryTable(table);
          return 0;
        }

        if (isCompiledQueryLike(result)) {
          io.stdout(outFmt === "json" ? JSON.stringify(result, jsonReplacer, 2) : formatSql(result.sql, { params: result.params }));
          return 0;
        }

        io.stdout(outFmt === "json" ? JSON.stringify(result, jsonReplacer, 2) : formatValue(result));
        return 0;
      } finally {
        if (conn) await conn.disconnect();
      }
    }

    if (cmd === "mcp") {
      const fileFlag = strFlag(flags, "file");
      const target = resolveConnectionTarget(flags, process.env, { ignoreEnv: Boolean(fileFlag) });
      const resolvedSnap = !fileFlag ? resolveCliSnapshot(flags, { allowAuto: target.mode === "none" }) : undefined;
      const snap = resolvedSnap ? loadCliSnapshot(resolvedSnap) : undefined;
      const databases = dbListFromFlags(multiFlags) ?? envDatabaseList();
      const auth = await authFromFlags(flags, io);

      const maxScanRowsRaw = strFlag(flags, "max-scan-rows");
      const maxScanBytesRaw = strFlag(flags, "max-scan-bytes");
      const maxRowsRaw = strFlag(flags, "max-rows");
      const parsePosInt = (raw: string | undefined, flagName: string): number | undefined => {
        if (raw === undefined) return undefined;
        if (!/^\d+$/.test(raw)) fail("E-TYPE", `chdf mcp ${flagName} must be a positive integer.`);
        const n = Number(raw);
        if (!Number.isSafeInteger(n) || n < 1) fail("E-TYPE", `chdf mcp ${flagName} must be a positive integer.`);
        return n;
      };
      const maxScanRows = parsePosInt(maxScanRowsRaw, "--max-scan-rows");
      const maxScanBytes = parsePosInt(maxScanBytesRaw, "--max-scan-bytes");
      const maxRows = parsePosInt(maxRowsRaw, "--max-rows");
      const allowSafePlans = flags["allow-safe-plans"] === true;
      const requireCausal = flags["require-causal"] === true;

      let loadedModel: SemanticModel<any, any> | undefined;
      const modelPath = strFlag(flags, "model");
      if (modelPath) {
        const mod = await importUserModule(modelPath);
        const candidate = (mod["model"] ?? mod["default"]) as Record<string, unknown> | undefined;
        if (
          !candidate ||
          typeof candidate !== "object" ||
          typeof candidate["describe"] !== "function" ||
          typeof candidate["safeValidateRequest"] !== "function" ||
          typeof candidate["request"] !== "function"
        ) {
          fail("E-TYPE", `Model module ${JSON.stringify(modelPath)} must export a SemanticModel (named \`model\` or default export).`);
        }
        loadedModel = candidate as unknown as SemanticModel<any, any>;
      }

      let loadedManifest: unknown;
      const manifestPath = strFlag(flags, "manifest");
      if (manifestPath) {
        const absManifest = resolve(manifestPath);
        if (absManifest.toLowerCase().endsWith(".json")) {
          loadedManifest = JSON.parse(readFileSync(absManifest, "utf8")) as unknown;
        } else {
          const mod = await importUserModule(manifestPath);
          loadedManifest = mod["manifest"] ?? mod["default"];
        }
      }

      let conn: Connection | undefined;
      let cat: Catalog | undefined;
      let createdFileView: { readonly db: string; readonly table: string } | undefined;
      try {
        if (fileFlag) {
          if (target.mode === "remote") {
            fail("E-CAPABILITY", "chdf mcp --file requires embedded chDB (--local or omit --url); remote servers cannot register local files as views.");
          }
          const { descriptor, defaultTable } = fileSourceFromFlags(flags);
          const targetDb = ident(databases?.[0] ?? "default");
          const safeTable = ident(defaultTable);
          const localConn = await connectLocal({
            path: target.path,
            database: targetDb,
            databases: databases?.length ? databases : [targetDb],
          });
          conn = localConn as unknown as Connection;
          // Validate the file is readable before registering it as a view.
          await openSource(conn, descriptor);
          if (targetDb !== "default") {
            await localConn.exec(`CREATE DATABASE IF NOT EXISTS ${quote(targetDb)}`);
          }
          await localConn.exec(`CREATE OR REPLACE VIEW ${quote(targetDb)}.${quote(safeTable)} AS SELECT * FROM ${descriptor.sql}`);
          createdFileView = { db: targetDb, table: safeTable };
          await localConn.refresh();
        } else if (target.mode !== "none") {
          if (snap) {
            conn = await openSnapshotConnection(snap, target.mode === "local", target.path, target.url, auth);
          } else if (target.mode === "local") {
            conn = (await connectLocal({ path: target.path, ...(databases?.length ? { databases } : {}) })) as unknown as Connection;
          } else {
            conn = await connect({ url: target.url!, ...(auth ? { auth } : {}), ...(databases?.length ? { databases } : {}) });
          }
        } else if (snap) {
          cat = catalog(snap) as Catalog;
        }

        await serveMcpStdio({
          ...(conn ? { conn } : cat ? { catalog: cat } : {}),
          ...(loadedModel ? { model: loadedModel } : {}),
          ...(loadedManifest !== undefined ? { manifest: loadedManifest as never } : {}),
          ...(allowSafePlans ? { allowSafePlans: true } : {}),
          ...(requireCausal ? { requireCausal: true } : {}),
          ...(maxScanRows !== undefined ? { maxScanRows } : {}),
          ...(maxScanBytes !== undefined ? { maxScanBytes } : {}),
          ...(maxRows !== undefined ? { maxRows } : {}),
          ...(target.mode === "remote" && target.url ? { sealedUrl: target.url } : {}),
          ...(io.input ? { input: io.input as never } : {}),
          ...(io.output ? { output: io.output as never } : {}),
          ...(io.signal ? { signal: io.signal } : {}),
        });
        return 0;
      } finally {
        if (conn && createdFileView) {
          const execFn = (conn as unknown as { exec?: (sql: string) => Promise<void> }).exec;
          if (typeof execFn === "function") {
            await execFn(`DROP VIEW IF EXISTS ${quote(createdFileView.db)}.${quote(createdFileView.table)}`).catch(() => {});
          }
        }
        if (conn) await conn.disconnect();
      }
    }

    if (cmd === "migrate") {
      const fromSrc = strFlag(flags, "from");
      const toSrc = strFlag(flags, "to");
      if (!fromSrc || !toSrc) {
        fail("E-TYPE", "chdf migrate requires both --from <prev.json|url|ddl.sql> and --to <next.json|url|ddl.sql>.");
      }
      const allowDestructive = flags["allow-destructive"] === true;
      const apply = flags["apply"] === true;
      const asJson = flags["json"] === true;
      const target = resolveConnectionTarget(flags);
      const databases = dbListFromFlags(multiFlags) ?? envDatabaseList();
      const auth = await authFromFlags(flags, io);

      if (apply && target.mode === "none") {
        fail("E-TYPE", "chdf migrate --apply requires --url <ch-url> (or CHDF_URL) or --local [--path <dir>].");
      }

      const loadSnapshotSource = async (src: string): Promise<CatalogSnapshot> => {
        const chdbSrcPath = parseChdbUrl(src);
        if (chdbSrcPath !== undefined) {
          const localConn = await connectLocal({
            path: chdbSrcPath,
            ...(databases?.length ? { databases } : {}),
          });
          try {
            const snap = connectionSnapshot(localConn as unknown as Connection);
            if (!snap) fail("E-CAPABILITY", `Could not introspect catalog snapshot from ${src}.`);
            return snap;
          } finally {
            await localConn.disconnect();
          }
        }
        if (/^https?:\/\//i.test(src)) {
          const liveConn = await connect({
            url: src,
            ...(auth ? { auth } : {}),
            ...(databases?.length ? { databases } : {}),
          });
          try {
            const snap = connectionSnapshot(liveConn);
            if (!snap) fail("E-CAPABILITY", `Could not introspect catalog snapshot from ${src}.`);
            return snap;
          } finally {
            await liveConn.disconnect();
          }
        }
        const abs = resolve(src);
        const text = readFileSync(abs, "utf8");
        if (/\.(?:sql|ddl)$/i.test(abs)) {
          return fromDdl(text, databases?.length ? { database: databases[0]! } : {});
        }
        return JSON.parse(text) as CatalogSnapshot;
      };

      const prevSnap = await loadSnapshotSource(fromSrc);
      const nextSnap = await loadSnapshotSource(toSrc);
      const plan = planMigration(prevSnap, nextSnap, {
        allowDestructive,
        ...(databases?.length ? { databases } : {}),
      });

      let executed = 0;
      if (apply && plan.statements.length > 0) {
        if (target.mode === "local") {
          const localConn = await connectLocal({ path: target.path });
          try {
            executed = await executeDdlStatements(localConn, plan.statements);
          } finally {
            await localConn.disconnect();
          }
        } else {
          const transport = createDirectTransport({ url: target.url!, ...(auth ? { auth } : {}) });
          try {
            await transport.probe();
            executed = await executeDdlStatements(transport, plan.statements);
          } finally {
            if ("close" in transport && typeof transport.close === "function") {
              await (transport as { close(): Promise<void> }).close().catch(() => {});
            }
          }
        }
      }

      if (asJson) {
        io.stdout(JSON.stringify(apply ? { ...plan, applied: true, executed } : plan, jsonReplacer, 2));
      } else {
        if (plan.sql) {
          io.stdout(plan.sql.trimEnd());
        } else {
          io.stdout("-- No schema changes.");
        }
        if (plan.blocked.length > 0) {
          io.stderr(`Blocked ${plan.blocked.length} destructive change(s) (re-run with --allow-destructive to emit):`);
          for (const item of plan.blocked) io.stderr(`  - [${item.kind}] ${item.target}: ${item.reason}`);
        }
        if (plan.advisories.length > 0) {
          io.stderr(`Advisories (${plan.advisories.length}):`);
          for (const item of plan.advisories) io.stderr(`  - [${item.kind}] ${item.target}: ${item.reason}`);
        }
        if (apply) {
          io.stderr(`Applied ${executed} statement(s).`);
        }
      }
      return 0;
    }

    if (cmd === "seed") {
      const catalogPath = strFlag(flags, "catalog");
      if (!catalogPath) {
        fail("E-TYPE", "chdf seed requires --catalog <catalog.json|ddl.sql>.");
      }
      const dryRun = flags["dry-run"] === true;
      const asJson = flags["json"] === true;
      const targetDatabase = strFlag(flags, "database") ?? strFlag(flags, "db");
      const target = resolveConnectionTarget(flags);
      const auth = await authFromFlags(flags, io);

      if (!dryRun && target.mode === "none") {
        fail("E-TYPE", "chdf seed requires --url <ch-url> (or CHDF_URL), --local [--path <dir>], or --dry-run.");
      }

      const absCatalog = resolve(catalogPath);
      const rawText = readFileSync(absCatalog, "utf8");
      const snap: CatalogSnapshot = /\.(?:sql|ddl)$/i.test(absCatalog)
        ? fromDdl(rawText, targetDatabase ? { database: targetDatabase } : {})
        : (JSON.parse(rawText) as CatalogSnapshot);

      const seedOpts = {
        localEngines: true,
        ...(targetDatabase ? { targetDatabase } : {}),
      };

      if (dryRun) {
        const plan = snapshotToDdl(snap, seedOpts);
        if (asJson) {
          io.stdout(JSON.stringify({ ...plan, executed: 0, dryRun: true }, jsonReplacer, 2));
        } else {
          io.stdout(plan.sql ? plan.sql.trimEnd() : "-- Nothing to seed.");
          if (plan.skipped.length > 0) {
            io.stderr(`Skipped ${plan.skipped.length} item(s):`);
            for (const s of plan.skipped) io.stderr(`  - ${s.name}: ${s.reason}`);
          }
        }
        return 0;
      }

      let result;
      if (target.mode === "local") {
        const localConn = await connectLocal({ path: target.path });
        try {
          result = await seedCatalog(localConn, snap, seedOpts);
        } finally {
          await localConn.disconnect();
        }
      } else {
        const transport = createDirectTransport({ url: target.url!, ...(auth ? { auth } : {}) });
        try {
          await transport.probe();
          result = await seedCatalog(transport, snap, seedOpts);
        } finally {
          if ("close" in transport && typeof transport.close === "function") {
            await (transport as { close(): Promise<void> }).close().catch(() => {});
          }
        }
      }

      if (asJson) {
        io.stdout(JSON.stringify(result, jsonReplacer, 2));
      } else {
        io.stdout(`Seeded ${result.tables.length} table(s) across ${result.databases.length} database(s) (${result.executed} statement(s)).`);
        if (result.skipped.length > 0) {
          io.stderr(`Skipped ${result.skipped.length} item(s):`);
          for (const s of result.skipped) io.stderr(`  - ${s.name}: ${s.reason}`);
        }
      }
      return 0;
    }

    if (cmd === "dev") {
      if (positional.length > 0) {
        fail("E-TYPE", `chdf dev does not take positional arguments (got ${JSON.stringify(positional[0])}).`, {
          suggestion: `Run "chdf dev --help" to see supported options.`,
        });
      }
      const port = parseNonNegIntFlag(flags, "port", 8124, "dev");
      if (port > 65_535) fail("E-TYPE", `chdf dev --port must be in 0..65535, got ${port}.`);
      const host = strFlag(flags, "host") ?? "127.0.0.1";
      const target = resolveConnectionTarget(flags);
      const auth = await authFromFlags(flags, io);
      const ddlFlag = strFlag(flags, "ddl");
      const seedFlag = strFlag(flags, "seed");
      const queriesFlag = strFlag(flags, "queries");
      const snapshotFlag = strFlag(flags, "snapshot");
      const handle = await startDevServer({
        port,
        host,
        ...(target.mode === "remote"
          ? { url: target.url! }
          : { local: true, path: target.path }),
        ...(auth ? { auth } : {}),
        ...(ddlFlag ? { ddl: ddlFlag } : {}),
        ...(seedFlag ? { seed: seedFlag } : {}),
        ...(queriesFlag ? { queries: queriesFlag } : {}),
        ...(snapshotFlag ? { snapshot: snapshotFlag } : {}),
        mcp: flags["mcp"] === true,
        watch: flags["no-watch"] !== true,
        guard: flags["guard"] === true,
        ...(io.signal ? { signal: io.signal } : {}),
        log: (m) => io.stdout(m),
        logError: (m) => io.stderr(m),
      });
      if (io.signal?.aborted) {
        await handle.close();
        return 0;
      }
      await new Promise<void>((resolveStop) => {
        const finish = (): void => {
          io.signal?.removeEventListener("abort", finish);
          process.removeListener("SIGINT", finish);
          process.removeListener("SIGTERM", finish);
          resolveStop();
        };
        io.signal?.addEventListener("abort", finish, { once: true });
        process.once("SIGINT", finish);
        process.once("SIGTERM", finish);
      });
      await handle.close();
      return 0;
    }

    if (cmd === "explore" || cmd === "studio") {
      if (positional.length > 0) {
        fail("E-TYPE", `chdf ${cmd} does not take positional arguments (got ${JSON.stringify(positional[0])}).`, {
          suggestion: `Run "chdf ${cmd} --help" to see supported options.`,
        });
      }
      const port = parseNonNegIntFlag(flags, "port", 8125, cmd);
      if (port > 65_535) fail("E-TYPE", `chdf ${cmd} --port must be in 0..65535, got ${port}.`);
      const host = strFlag(flags, "host") ?? "127.0.0.1";
      const bundlePath = strFlag(flags, "bundle");
      const fileFlag = strFlag(flags, "file");
      const target = resolveConnectionTarget(flags, process.env, { ignoreEnv: Boolean(bundlePath || fileFlag) });
      const auth = await authFromFlags(flags, io);
      const tabFlag = strFlag(flags, "tab");
      if (tabFlag !== undefined && tabFlag !== "explorer" && tabFlag !== "metrics" && tabFlag !== "code" && tabFlag !== "ops") {
        fail("E-TYPE", `chdf ${cmd} --tab must be "explorer", "metrics", "code", or "ops", got ${JSON.stringify(tabFlag)}.`);
      }
      const limitFlag = flags["limit"] !== undefined ? parseNonNegIntFlag(flags, "limit", 500, cmd) : undefined;
      const explicitVerifyKey = strFlag(flags, "verify-key");
      const bundleKeyArg = explicitVerifyKey ?? (bundlePath && !strFlag(flags, "user") ? strFlag(flags, "key") : undefined);
      const keyEnv = strFlag(flags, "key-env");
      const publicKeyArg = strFlag(flags, "public-key");
      const publicKeyFile = strFlag(flags, "public-key-file");
      const keyId = strFlag(flags, "key-id");
      if (explicitVerifyKey !== undefined && strFlag(flags, "key") !== undefined && !strFlag(flags, "user")) {
        fail("E-TYPE", "Cannot combine --verify-key and --key.");
      }
      if (bundleKeyArg !== undefined && keyEnv !== undefined) {
        fail("E-TYPE", "Cannot combine --key/--verify-key and --key-env.");
      }
      if (publicKeyArg !== undefined && publicKeyFile !== undefined) {
        fail("E-TYPE", "Cannot combine --public-key and --public-key-file.");
      }
      if ((bundleKeyArg !== undefined || keyEnv !== undefined) && (publicKeyArg !== undefined || publicKeyFile !== undefined)) {
        fail("E-TYPE", "Cannot combine HMAC (--key/--verify-key/--key-env) and Ed25519 (--public-key/--public-key-file) verification flags.");
      }
      let verifyKey: string | undefined;
      if (bundleKeyArg !== undefined) {
        io.stderr("Warning: passing a verification key on the command line exposes secrets in process listings; prefer --key-env instead.");
        verifyKey = bundleKeyArg;
      } else if (keyEnv !== undefined) {
        const envVal = process.env[keyEnv];
        if (!envVal) {
          fail("E-VALUE", `Environment variable ${JSON.stringify(keyEnv)} for --key-env is unset or empty.`);
        }
        verifyKey = envVal;
      }
      const publicKey =
        publicKeyArg !== undefined
          ? publicKeyArg
          : publicKeyFile !== undefined
            ? readFileSync(resolve(publicKeyFile), "utf8")
            : undefined;
      const handle = await startExploreServer({
        port,
        host,
        mode: cmd,
        ...(tabFlag ? { initialTab: tabFlag } : {}),
        ...(strFlag(flags, "title") ? { title: strFlag(flags, "title")! } : {}),
        ...(target.mode === "remote" ? { url: target.url! } : {}),
        ...(auth ? { auth } : {}),
        ...(target.mode === "local" ? { local: true, path: target.path } : {}),
        ...(fileFlag ? { file: fileFlag } : {}),
        ...(bundlePath ? { bundle: bundlePath } : {}),
        ...(verifyKey !== undefined ? { verifyKey } : {}),
        ...(publicKey !== undefined ? { publicKey } : {}),
        ...(keyId !== undefined ? { keyId } : {}),
        ...(strFlag(flags, "snapshot") ? { snapshot: strFlag(flags, "snapshot")! } : {}),
        ...(strFlag(flags, "ddl") ? { ddl: strFlag(flags, "ddl")! } : {}),
        ...(strFlag(flags, "table") ? { table: strFlag(flags, "table")! } : {}),
        ...(limitFlag !== undefined ? { maxRows: limitFlag } : {}),
        ...(io.signal ? { signal: io.signal } : {}),
        log: (m) => io.stdout(m),
      });
      if (io.signal?.aborted) {
        await handle.close();
        return 0;
      }
      await new Promise<void>((resolveStop) => {
        const finish = (): void => {
          io.signal?.removeEventListener("abort", finish);
          process.removeListener("SIGINT", finish);
          process.removeListener("SIGTERM", finish);
          resolveStop();
        };
        io.signal?.addEventListener("abort", finish, { once: true });
        process.once("SIGINT", finish);
        process.once("SIGTERM", finish);
      });
      await handle.close();
      return 0;
    }

    if (cmd === "audience") {
      const sub = positional[0];
      if (sub !== "build") {
        fail("E-TYPE", `chdf audience expects subcommand "build" (got ${JSON.stringify(sub ?? "")}).`, {
          suggestion: 'Run "chdf audience build <view.ts|.json> --data <bundle.json> --out <report.html>".',
        });
      }
      const viewPath = positional[1];
      if (!viewPath) {
        fail("E-TYPE", "chdf audience build requires a view path: chdf audience build <view.ts|.json> --data <bundle.json> --out <report.html>.");
      }
      if (positional.length > 2) {
        fail("E-TYPE", `chdf audience build accepts one view path (got ${positional.length - 1}).`);
      }
      const dataPath = strFlag(flags, "data");
      const outPath = strFlag(flags, "out");
      if (!dataPath) fail("E-TYPE", "chdf audience build requires --data <bundle.json>.");
      if (!outPath) fail("E-TYPE", "chdf audience build requires --out <report.html>.");
      const keyArg = strFlag(flags, "key");
      const keyEnv = strFlag(flags, "key-env");
      const publicKeyArg = strFlag(flags, "public-key");
      const publicKeyFile = strFlag(flags, "public-key-file");
      const keyId = strFlag(flags, "key-id");
      if (keyArg !== undefined && keyEnv !== undefined) fail("E-TYPE", "Cannot combine --key and --key-env.");
      if (publicKeyArg !== undefined && publicKeyFile !== undefined) fail("E-TYPE", "Cannot combine --public-key and --public-key-file.");
      if ((keyArg !== undefined || keyEnv !== undefined) && (publicKeyArg !== undefined || publicKeyFile !== undefined)) {
        fail("E-TYPE", "Cannot combine HMAC (--key/--key-env) and Ed25519 (--public-key/--public-key-file) verification flags.");
      }
      let verifyKey: string | undefined;
      if (keyArg !== undefined) {
        io.stderr("Warning: --key on the command line exposes secrets in process listings; prefer --key-env instead.");
        verifyKey = keyArg;
      } else if (keyEnv !== undefined) {
        const envVal = process.env[keyEnv];
        if (!envVal) fail("E-VALUE", `Environment variable ${JSON.stringify(keyEnv)} for --key-env is unset or empty.`);
        verifyKey = envVal;
      }
      const publicKey =
        publicKeyArg !== undefined
          ? publicKeyArg
          : publicKeyFile !== undefined
            ? readFileSync(resolve(publicKeyFile), "utf8")
            : undefined;
      const rHmacArg = strFlag(flags, "receipt-hmac-key");
      const rHmacEnv = strFlag(flags, "receipt-hmac-key-env");
      const rPubArg = strFlag(flags, "receipt-public-key");
      const rPubFile = strFlag(flags, "receipt-public-key-file");
      if (rHmacArg !== undefined && rHmacEnv !== undefined) fail("E-TYPE", "Cannot combine --receipt-hmac-key and --receipt-hmac-key-env.");
      if (rPubArg !== undefined && rPubFile !== undefined) fail("E-TYPE", "Cannot combine --receipt-public-key and --receipt-public-key-file.");
      if ((rHmacArg !== undefined || rHmacEnv !== undefined) && (rPubArg !== undefined || rPubFile !== undefined)) {
        fail("E-TYPE", "Cannot combine receipt HMAC and Ed25519 verification flags.");
      }
      let receiptHmacKey: string | undefined;
      if (rHmacArg !== undefined) {
        io.stderr("Warning: --receipt-hmac-key on the command line exposes secrets in process listings; prefer --receipt-hmac-key-env instead.");
        receiptHmacKey = rHmacArg;
      } else if (rHmacEnv !== undefined) {
        const envVal = process.env[rHmacEnv];
        if (!envVal) fail("E-VALUE", `Environment variable ${JSON.stringify(rHmacEnv)} for --receipt-hmac-key-env is unset or empty.`);
        receiptHmacKey = envVal;
      }
      const receiptPublicKey =
        rPubArg !== undefined
          ? rPubArg
          : rPubFile !== undefined
            ? readFileSync(resolve(rPubFile), "utf8")
            : undefined;
      const strict = flags["strict"] !== false;
      const verifyBundle = flags["verify-bundle"] === undefined ? undefined : flags["verify-bundle"] !== false;
      const requireSignature = flags["require-signature"] === true ? true : undefined;
      const requireReceiptSignature = flags["require-receipt-signature"] === true ? true : undefined;
      const result = await buildAudienceReportFile({
        viewPath,
        dataPath,
        outPath,
        ...(strFlag(flags, "title") !== undefined ? { title: strFlag(flags, "title")! } : {}),
        strict,
        ...(strFlag(flags, "generated-at") !== undefined ? { generatedAt: strFlag(flags, "generated-at")! } : {}),
        ...(verifyBundle !== undefined ? { verifyBundle } : {}),
        ...(verifyKey !== undefined ? { verifyKey } : {}),
        ...(publicKey !== undefined ? { publicKey } : {}),
        ...(keyId !== undefined ? { keyId } : {}),
        ...(requireSignature !== undefined ? { requireSignature } : {}),
        ...(receiptHmacKey !== undefined ? { receiptHmacKey } : {}),
        ...(receiptPublicKey !== undefined ? { receiptPublicKey } : {}),
        ...(requireReceiptSignature !== undefined ? { requireReceiptSignature } : {}),
      });
      if (flags["json"] === true) {
        io.stdout(JSON.stringify({ ok: true, ...result }, jsonReplacer, 2));
      } else {
        io.stdout(`Wrote audience report ${result.outPath} (${result.bytes} bytes, strict=${String(result.strict)}).`);
      }
      return 0;
    }

    if (cmd === "incremental") {
      const entryPath = positional[0];
      if (!entryPath) {
        fail("E-TYPE", "chdf incremental requires a query module path: chdf incremental <module> [export].");
      }
      const exportFlag = strFlag(flags, "export");
      const posExport = positional[1];
      if (exportFlag && posExport && exportFlag !== posExport) {
        fail("E-TYPE", `Conflicting export names: positional ${JSON.stringify(posExport)} and --export ${JSON.stringify(exportFlag)}.`);
      }
      if (positional.length > 2) {
        fail("E-TYPE", `chdf incremental accepts at most 2 positional arguments (<module> [export]), got ${positional.length}.`);
      }
      const wantedExport = exportFlag ?? posExport;
      const explicitFormat = strFlag(flags, "format")?.toLowerCase();
      if (explicitFormat !== undefined && explicitFormat !== "plan" && explicitFormat !== "feldera" && explicitFormat !== "json") {
        fail("E-TYPE", `chdf incremental --format must be "plan", "feldera", or "json", got ${JSON.stringify(explicitFormat)}.`);
      }
      const asJson = flags["json"] === true || explicitFormat === "json";
      const modeFormat: "plan" | "feldera" = explicitFormat === "feldera" ? "feldera" : "plan";
      const rawPrefer = strFlag(flags, "prefer") ?? "auto";
      if (
        rawPrefer !== "auto" &&
        rawPrefer !== "clickhouse-incremental" &&
        rawPrefer !== "clickhouse-refreshable" &&
        rawPrefer !== "feldera-dbsp"
      ) {
        fail(
          "E-TYPE",
          `chdf incremental --prefer must be "auto", "clickhouse-incremental", "clickhouse-refreshable", or "feldera-dbsp", got ${JSON.stringify(rawPrefer)}.`,
        );
      }
      const prefer = rawPrefer as IncrementalizationPreference;
      const latenessFlag = strFlag(flags, "lateness");
      const latenessColumnFlag = strFlag(flags, "lateness-column");
      const viewFlag = strFlag(flags, "view");
      const mvDbFlag = strFlag(flags, "mv-db");
      const mvTableFlag = strFlag(flags, "mv-table");
      const mvViewFlag = strFlag(flags, "mv-view");
      const refreshFlag = strFlag(flags, "refresh");
      const outPath = strFlag(flags, "out");
      const resolvedSnap = resolveCliSnapshot(flags);
      const loadedSnap = resolvedSnap ? loadCliSnapshot(resolvedSnap) : undefined;
      const cat = loadedSnap ? (catalog(loadedSnap) as Catalog) : undefined;

      const { queries } = await loadQueryModule(entryPath);
      let aliases = Object.keys(queries).sort();
      if (wantedExport) {
        if (!Object.prototype.hasOwnProperty.call(queries, wantedExport)) {
          const near = nearest(wantedExport, aliases);
          fail("E-NAME", `Export ${JSON.stringify(wantedExport)} not found in ${entryPath}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
        }
        aliases = [wantedExport];
      }
      if (aliases.length > 1 && (viewFlag || mvTableFlag || mvViewFlag)) {
        fail("E-TYPE", "Specify a single export name when using --view, --mv-table, or --mv-view.");
      }

      const entries: { readonly alias: string; readonly plan: ReturnType<typeof planIncrementalization>; readonly feldera?: ReturnType<typeof emitFelderaSql> }[] = [];
      for (const alias of aliases) {
        const raw = queries[alias]!;
        const frame =
          typeof raw === "function"
            ? cat
              ? await (raw as (c: Catalog) => unknown)(cat)
              : fail("E-TYPE", `${alias} requires --snapshot (or CHDF_SNAPSHOT / ./catalog.json)`)
            : raw;
        if (!isFrame(frame)) fail("E-TYPE", `${alias} is not a Frame.`);
        const apiFrame = frame as unknown as Parameters<typeof emitFelderaSql>[0];
        const opts = {
          prefer,
          ...(latenessFlag !== undefined ? { lateness: latenessFlag } : {}),
          ...(latenessColumnFlag !== undefined ? { latenessColumn: latenessColumnFlag } : {}),
          ...(mvDbFlag !== undefined ? { database: mvDbFlag } : {}),
          ...(mvTableFlag !== undefined ? { tableName: mvTableFlag } : {}),
          ...(viewFlag !== undefined ? { viewName: viewFlag } : mvViewFlag !== undefined ? { viewName: mvViewFlag } : {}),
          ...(refreshFlag !== undefined ? { refresh: { every: refreshFlag } } : {}),
          ...(cat ? { catalog: cat } : {}),
        };
        if (modeFormat === "feldera") {
          const feldera = emitFelderaSql(apiFrame, {
            ...(viewFlag !== undefined ? { viewName: viewFlag } : aliases.length > 1 ? { viewName: alias } : {}),
            ...(latenessFlag !== undefined ? { lateness: latenessFlag } : {}),
            ...(latenessColumnFlag !== undefined ? { latenessColumn: latenessColumnFlag } : {}),
            ...(cat ? { catalog: cat } : {}),
          });
          const plan = planIncrementalization(apiFrame, { ...opts, prefer: "feldera-dbsp" });
          entries.push({ alias, plan, feldera });
        } else {
          const plan = planIncrementalization(apiFrame, opts);
          entries.push({ alias, plan });
        }
      }

      let rendered: string;
      if (asJson && modeFormat === "feldera") {
        const serializeFeldera = (e: (typeof entries)[number]) => ({
          alias: e.alias,
          format: "feldera" as const,
          route: e.plan.route,
          ...e.feldera!,
        });
        rendered = JSON.stringify(
          entries.length === 1 ? serializeFeldera(entries[0]!) : { format: "feldera", count: entries.length, queries: entries.map(serializeFeldera) },
          jsonReplacer,
          2,
        );
      } else if (asJson) {
        const serializePlan = (e: (typeof entries)[number]) => {
          const { clickhouseMv, felderaProgram, ...rest } = e.plan;
          return {
            alias: e.alias,
            ...rest,
            ...(clickhouseMv ? { clickhouseTarget: clickhouseMv.target } : {}),
            ...(felderaProgram ? { felderaViewName: felderaProgram.viewName, felderaWarnings: felderaProgram.warnings } : {}),
          };
        };
        rendered = JSON.stringify(
          entries.length === 1 ? serializePlan(entries[0]!) : { count: entries.length, queries: entries.map(serializePlan) },
          jsonReplacer,
          2,
        );
      } else if (modeFormat === "feldera") {
        rendered = entries
          .map((e) => (entries.length > 1 ? `-- query: ${e.alias}\n${e.feldera!.sql.trimEnd()}` : e.feldera!.sql.trimEnd()))
          .join("\n\n");
      } else {
        rendered = entries
          .map((e) => {
            const p = e.plan;
            const lines = [
              `query:    ${e.alias}`,
              `route:    ${p.route}`,
              `planHash: ${p.planHash.slice(0, 12)}`,
              `features: ${p.detectedFeatures.length ? p.detectedFeatures.join(", ") : "(none)"}`,
              `lateness: ${p.inferredLateness.column ? `${p.inferredLateness.column} ` : ""}${p.inferredLateness.intervalSql} (${p.inferredLateness.source})`,
              ...p.reasons.map((r) => `reason:   ${r}`),
              ...p.blockers.map((b) => `blocker:  [${b.engine}] ${b.code}: ${b.reason}`),
            ];
            return lines.join("\n");
          })
          .join("\n\n");
      }

      if (outPath) {
        const absOut = resolve(outPath);
        mkdirSync(dirname(absOut), { recursive: true });
        writeFileSync(absOut, `${rendered}\n`, "utf8");
        if (asJson) {
          io.stdout(
            JSON.stringify(
              {
                ok: true,
                out: absOut,
                format: modeFormat,
                count: entries.length,
                queries: entries.map((e) => e.alias),
              },
              jsonReplacer,
              2,
            ),
          );
        } else {
          io.stdout(`Wrote incremental output to ${absOut}.`);
        }
      } else {
        io.stdout(rendered);
      }
      return 0;
    }

    if (cmd === "verify-receipt") {
      const target = positional[0];
      if (!target) {
        fail("E-TYPE", "chdf verify-receipt requires a receipt file path or '-' for stdin.");
      }
      if (positional.length > 1) {
        fail("E-TYPE", `chdf verify-receipt accepts one input path or '-' (got ${positional.length}).`);
      }
      const hmacKeyArg = strFlag(flags, "hmac-key");
      const hmacKeyEnv = strFlag(flags, "hmac-key-env");
      if (hmacKeyArg !== undefined && hmacKeyEnv !== undefined) {
        fail("E-TYPE", "Cannot combine --hmac-key and --hmac-key-env.");
      }
      const publicKeyArg = strFlag(flags, "public-key");
      const publicKeyFile = strFlag(flags, "public-key-file");
      if (publicKeyArg !== undefined && publicKeyFile !== undefined) {
        fail("E-TYPE", "Cannot combine --public-key and --public-key-file.");
      }
      if ((hmacKeyArg !== undefined || hmacKeyEnv !== undefined) && (publicKeyArg !== undefined || publicKeyFile !== undefined)) {
        fail("E-TYPE", "Cannot combine HMAC (--hmac-key / --hmac-key-env) and Ed25519 (--public-key / --public-key-file) verification flags.");
      }
      let hmacKey: string | undefined;
      if (hmacKeyArg !== undefined) {
        io.stderr("Warning: --hmac-key on the command line exposes secrets in process listings; prefer --hmac-key-env instead.");
        hmacKey = hmacKeyArg;
      } else if (hmacKeyEnv !== undefined) {
        const envVal = process.env[hmacKeyEnv];
        if (!envVal) {
          fail("E-VALUE", `Environment variable ${JSON.stringify(hmacKeyEnv)} for --hmac-key-env is unset or empty.`);
        }
        hmacKey = envVal;
      }

      const publicKey =
        publicKeyArg !== undefined
          ? publicKeyArg
          : publicKeyFile !== undefined
            ? readFileSync(resolve(publicKeyFile), "utf8")
            : undefined;

      const rawText = target === "-" ? (io.readStdin ? await io.readStdin() : "") : readFileSync(resolve(target), "utf8");
      const trimmed = rawText.trim();
      if (!trimmed) {
        fail("E-VALUE", "Receipt input is empty.");
      }

      let mode: "single" | "chain" = "chain";
      let receipts: unknown[];
      let inferredGenesis: string | undefined;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          receipts = parsed;
        } else if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          if (!Object.hasOwn(obj, "receiptVersion") && Object.hasOwn(obj, "receipts") && Array.isArray(obj["receipts"])) {
            receipts = obj["receipts"];
            if (typeof obj["genesisHash"] === "string") inferredGenesis = obj["genesisHash"];
          } else {
            mode = "single";
            receipts = [parsed];
          }
        } else {
          fail("E-VALUE", "Receipt JSON must be a receipt object, an array of receipts, or a ledger export object.");
        }
      } catch (jsonErr) {
        if (jsonErr instanceof ChdfError) throw jsonErr;
        const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        receipts = lines.map((line, i) => {
          try {
            return JSON.parse(line) as unknown;
          } catch {
            fail("E-VALUE", `Failed to parse NDJSON receipt on line ${i + 1}.`);
          }
        });
      }

      const expectedGenesis = strFlag(flags, "expected-genesis") ?? inferredGenesis;
      const requireSignature = flags["require-signature"] === true;
      const verifyOpts: VerifyReceiptChainAsyncOptions = {
        ...(expectedGenesis !== undefined ? { expectedGenesis } : {}),
        ...(hmacKey !== undefined ? { key: hmacKey } : {}),
        ...(publicKey !== undefined ? { publicKey } : {}),
        ...(requireSignature ? { requireSignature: true } : {}),
      };
      const result = await verifyReceiptChainAsync(receipts, verifyOpts);
      if (flags["json"] === true) {
        io.stdout(JSON.stringify({ mode, ...result }, jsonReplacer, 2));
      } else if (result.ok) {
        io.stdout(
          mode === "single"
            ? `VALID receipt (head=${result.headHash}).`
            : `VALID receipt chain (${result.count} receipt(s), head=${result.headHash}).`,
        );
      } else {
        const lines = [
          mode === "single"
            ? `INVALID receipt (${result.failures[0]?.errors.length ?? 0} error(s)):`
            : `INVALID receipt chain (${result.failures.length} failure(s) of ${result.count}):`,
          ...result.failures.flatMap((f) => f.errors.map((e) => `  [${f.index}] ${e}`)),
        ];
        io.stderr(lines.join("\n"));
      }
      return result.ok ? 0 : 1;
    }

    if (wantsJsonError) {
      io.stderr(JSON.stringify({ ok: false, error: { code: "E-TYPE", message: `Unknown command ${JSON.stringify(cmd)}.` } }));
    } else {
      io.stderr(`Unknown command ${JSON.stringify(cmd)}.\n${USAGE}`);
    }
    return 1;
  } catch (err) {
    if (wantsJsonError) {
      const payload =
        err instanceof ChdfError
          ? { ok: false, error: { code: err.code, message: err.message, ...(err.suggestion ? { suggestion: err.suggestion } : {}) } }
          : { ok: false, error: { code: "E-UNKNOWN", message: err instanceof Error ? err.message : String(err) } };
      io.stderr(JSON.stringify(payload));
    } else {
      io.stderr(err instanceof Error ? err.message : String(err));
    }
    return 1;
  }
}

export function normalizeEntryHref(href: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return href;
  return href.replace(/^(file:\/\/\/)([a-z])(:|%3a)/i, (_, prefix: string, drive: string) => `${prefix}${drive.toLowerCase()}:`).toLowerCase();
}

function resolvedEntryHref(entry: string): string {
  try {
    return pathToFileURL(realpathSync(entry)).href;
  } catch {
    return pathToFileURL(resolve(entry)).href;
  }
}

if (process.argv[1] && normalizeEntryHref(import.meta.url) === normalizeEntryHref(resolvedEntryHref(process.argv[1]))) {
  runCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exit(code);
  });
}
