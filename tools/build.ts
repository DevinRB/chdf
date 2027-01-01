// Build script for release-ready npm packaging (`dist/*.js`, `dist/*.d.ts`, executable `dist/cli.js`).
//
// Design (decision 0097, #414):
// - Bundles all shared ESM entry points (`index`, `guide`, `arrow`, `sealed`, `seal`, `packs/*`, `chdb`, `sources`, `io`, `cli`)
//   with `splitting: true` so shared singletons (`Fr`, `ChdfError`, `codec.ts` Arrow registry, `Ex`, `TableImpl`)
//   are identical across every sub-path and CLI import while `chdf/sealed` stays 100% compiler-free, Arrow-free, and Node-free.
// - Preserves `import "./arrow.js"` inside `dist/index.js` so `package.json`'s
//   `"sideEffects": ["./dist/arrow.js", "./src/arrow.ts"]` retains automatic ArrowStream registration
//   in downstream bundlers while keeping pure folded exports (`model`, `local`, `source`, `ts`, `exact`)
//   tree-shakeable when unused.
// - Strips unused `types.binary` / `types.unary` tables from `dist/guide.js` via `guideTypesTrimPlugin`.
// - Keeps `dist/cli.js` executable (`#!/usr/bin/env node`, mode 0755) while sharing chunks with `dist/index.js`.
// - Emits clean `.d.ts` declarations backed by `spec/contracts.ts` (verified on TS 5.0 floor and TS 7.0 current).
//
// Usage:
//   npm run build                  build dist/
//   node tools/build.ts --verify   build dist/ and verify sealed isolation + runtime-to-.d.ts export parity

import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync, gzipSync } from "node:zlib";
import { build, type Plugin } from "esbuild";
import ts from "ts-floor";
import { guideTypesTrimPlugin, verifyPackTreeShaking, wkGeoJsonStubPlugin } from "./budgets.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = resolve(ROOT, "dist");

const PACK_NAMES = ["qf", "otel", "macro", "futures", "analytics", "genai", "ops"] as const;
const INTERNAL_PACK_HELPERS = ["_types", "_cols", "_shared"] as const;

interface ParsedPackDts {
  readonly contracts: Set<string>;
  readonly usedInternals: Set<string>;
  readonly usedSubmodules: Set<string>;
  readonly body: string;
}

function parseNamedTypeImports(src: string, packContext?: { readonly pack: string; readonly insideSubdir: boolean }): ParsedPackDts {
  const contracts = new Set<string>();
  const usedInternals = new Set<string>();
  const usedSubmodules = new Set<string>();
  const subRe = packContext
    ? packContext.insideSubdir
      ? /^\.\/([A-Za-z0-9_-]+)\.(?:ts|js)$/
      : new RegExp(`^\\.\\/${packContext.pack}\\/([A-Za-z0-9_-]+)\\.(?:ts|js)$`)
    : null;
  const body = src.replace(
    /^(?:import(?:\s+type)?|export(?:\s+type)?)\s+(?:\*|\{([\s\S]*?)\})\s+from\s+["']([^"']+)["'];?\r?\n?/gm,
    (full, names: string | undefined, spec: string) => {
      if (/^(?:\.\.\/)+spec\/contracts\.(?:ts|js)$/.test(spec) || /^\.\.?\/contracts\.js$/.test(spec)) {
        if (full.startsWith("import") && names) {
          for (const raw of names.split(",")) {
            const item = raw.trim();
            if (item) contracts.add(item);
          }
        }
        return "";
      }
      const internalMatch = /^(?:\.\.?\/)+(_(?:types|cols|shared))\.(?:ts|js)$/.exec(spec);
      if (internalMatch) {
        usedInternals.add(internalMatch[1]!);
        return "";
      }
      const subMatch = subRe?.exec(spec);
      if (subMatch && packContext) {
        usedSubmodules.add(`${packContext.pack}/${subMatch[1]!}`);
        return "";
      }
      return full;
    },
  );
  return { contracts, usedInternals, usedSubmodules, body };
}

/**
 * Emit self-contained `dist/packs/{qf,otel,macro,futures,analytics,genai,ops}.d.ts` directly from `src/packs/*.ts`
 * (and any internal `src/packs/<name>/*.ts` submodules) via `tsc --emitDeclarationOnly`, preserving all JSDoc comments,
 * rewriting contracts imports to `../contracts.js`, and inlining any referenced `src/packs/_*.ts` helpers and
 * submodules with zero internal imports.
 */
function emitPackDeclarations(): void {
  mkdirSync(resolve(DIST, "packs"), { recursive: true });
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-pack-dts-"));
  const subModuleFiles: string[] = [];
  const subModulesByPack = new Map<string, readonly string[]>();
  for (const name of PACK_NAMES) {
    const subDir = resolve(ROOT, "src/packs", name);
    if (!existsSync(subDir)) continue;
    const mods = readdirSync(subDir)
      .filter((file) => file.endsWith(".ts"))
      .sort()
      .map((file) => `${name}/${file.slice(0, -3)}`);
    if (mods.length > 0) {
      subModulesByPack.set(name, mods);
      for (const mod of mods) subModuleFiles.push(resolve(ROOT, `src/packs/${mod}.ts`));
    }
  }
  try {
    const tscBin = resolve(ROOT, "node_modules/typescript/bin/tsc");
    try {
      execFileSync(
        process.execPath,
        [
          tscBin,
          "--ignoreConfig",
          "--declaration",
          "--emitDeclarationOnly",
          "--target",
          "es2023",
          "--module",
          "nodenext",
          "--moduleResolution",
          "nodenext",
          "--strict",
          "--skipLibCheck",
          "--allowImportingTsExtensions",
          "--outDir",
          tmpDir,
          ...INTERNAL_PACK_HELPERS.map((name) => resolve(ROOT, `src/packs/${name}.ts`)),
          ...subModuleFiles,
          ...PACK_NAMES.map((name) => resolve(ROOT, `src/packs/${name}.ts`)),
        ],
        { cwd: ROOT, encoding: "utf8", stdio: "pipe" },
      );
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string };
      throw new Error(`Failed to emit pack declarations via tsc:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
    }

    const parsedInternals = new Map<string, ParsedPackDts>();
    for (const helper of INTERNAL_PACK_HELPERS) {
      const rawHelper = readFileSync(join(tmpDir, `src/packs/${helper}.d.ts`), "utf8");
      const parsed = parseNamedTypeImports(rawHelper);
      parsedInternals.set(helper, {
        ...parsed,
        body: parsed.body.trim().replace(/^export\s+(?=(?:type|interface|declare)\s+)/gm, ""),
      });
    }

    const parsedSubmodules = new Map<string, ParsedPackDts>();
    for (const [packName, mods] of subModulesByPack) {
      for (const mod of mods) {
        const rawSub = readFileSync(join(tmpDir, `src/packs/${mod}.d.ts`), "utf8");
        const parsed = parseNamedTypeImports(rawSub, { pack: packName, insideSubdir: true });
        parsedSubmodules.set(mod, {
          ...parsed,
          body: parsed.body.replace(/(?:^|\n)export\s*\{\s*\};\s*$/g, "").trim(),
        });
      }
    }

    const collectClosure = (roots: Set<string>, map: ReadonlyMap<string, ParsedPackDts>, next: (entry: ParsedPackDts) => Set<string>): readonly string[] => {
      const visited = new Set<string>();
      const order: string[] = [];
      const visit = (name: string): void => {
        if (visited.has(name)) return;
        visited.add(name);
        const entry = map.get(name);
        if (!entry) return;
        for (const dep of next(entry)) visit(dep);
        order.push(name);
      };
      for (const root of roots) visit(root);
      return order;
    };

    for (const name of PACK_NAMES) {
      const raw = readFileSync(join(tmpDir, `src/packs/${name}.d.ts`), "utf8");
      const parsed = parseNamedTypeImports(raw, { pack: name, insideSubdir: false });
      const mergedContracts = new Set(parsed.contracts);
      const subClosure = collectClosure(parsed.usedSubmodules, parsedSubmodules, (e) => e.usedSubmodules);
      const rootInternals = new Set(parsed.usedInternals);
      for (const mod of subClosure) {
        const sub = parsedSubmodules.get(mod)!;
        for (const item of sub.contracts) mergedContracts.add(item);
        for (const helper of sub.usedInternals) rootInternals.add(helper);
      }
      const closure = collectClosure(rootInternals, parsedInternals, (e) => e.usedInternals);
      for (const helper of closure) {
        for (const item of parsedInternals.get(helper)!.contracts) mergedContracts.add(item);
      }

      const sortedContracts = [...mergedContracts].sort();
      const importHeader =
        sortedContracts.length > 0
          ? `import type {\n${sortedContracts.map((s) => `  ${s},`).join("\n")}\n} from "../contracts.js";\n`
          : "";

      const sections = [importHeader.trimEnd()];
      for (const helper of closure) {
        const helperBody = parsedInternals.get(helper)!.body;
        if (helperBody.length > 0) sections.push(helperBody);
      }
      for (const mod of subClosure) {
        const subBody = parsedSubmodules.get(mod)!.body;
        if (subBody.length > 0) sections.push(subBody);
      }
      const rewrittenBody = parsed.body
        .replace(/(from\s+["'])(?:\.\.\/)+spec\/contracts\.(?:ts|js)(["'])/g, "$1../contracts.js$2")
        .trim();
      sections.push(rewrittenBody);

      const rawFinal = `${sections.filter(Boolean).join("\n\n")}\n`;
      const finalDts = /(?:^|\n)export\s*\{\s*\};\s*$/.test(rawFinal) ? rawFinal : `${rawFinal}export {};\n`;

      // Verify zero dangling relative imports and preserved JSDoc blocks.
      for (const m of finalDts.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
        if (m[1] !== "../contracts.js") {
          throw new Error(`Unexpected import ${JSON.stringify(m[1])} in emitted dist/packs/${name}.d.ts`);
        }
      }
      if (!finalDts.includes("/**")) {
        throw new Error(`Expected preserved JSDoc comments in emitted dist/packs/${name}.d.ts`);
      }

      writeFileSync(resolve(DIST, `packs/${name}.d.ts`), finalDts, "utf8");
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Keep `import "./arrow.ts"` inside `src/index.ts` as an explicit `import "./arrow.js"`
 * edge in `dist/index.js`, so `registerArrowCodec(arrowCodec)` lives directly in `dist/arrow.js`
 * (matching `package.json`'s `sideEffects`) rather than in an unlisted split chunk.
 */
const preserveArrowSideEffectPlugin: Plugin = {
  name: "preserve-arrow-side-effect",
  setup(b) {
    b.onResolve({ filter: /^\.\/arrow\.ts$/ }, (args) =>
      args.importer.endsWith("/src/index.ts") ||
      args.importer.endsWith("\\src\\index.ts") ||
      args.importer.endsWith("/src/io.ts") ||
      args.importer.endsWith("\\src\\io.ts")
        ? { path: "./arrow.js", external: true }
        : null,
    );
    // Keep `dist/cli.js` importing root subpath entry points (`./io.js`, `./guide.js`, `./seal.js`,
    // `./chdb.js`, `./sources.js`) directly so `src/io.ts` stays at `dist/io.js` (preserving its
    // `./arrow.js` side-effect edge) while `cli.js` still shares `Fr`/`ChdfError` chunks with `index.js`.
    const CLI_ROOT_SUBPATHS: Readonly<Record<string, string>> = {
      "./io.ts": "./io.js",
      "./guide.ts": "./guide.js",
      "./guide-packs.ts": "./guide/packs.js",
      "./seal.ts": "./seal.js",
      "./chdb.ts": "./chdb.js",
      "./sources.ts": "./sources.js",
      "./packs/ops.ts": "./packs/ops.js",
      "./mcp.ts": "./mcp.js",
      "./ddl.ts": "./ddl.js",
      "./mosaic.ts": "./mosaic.js",
      "./sealed.ts": "./sealed.js",
      "./audience.ts": "./audience.js",
      "./receipt.ts": "./receipt.js",
    };
    b.onResolve({ filter: /^\.\/(?:io|guide|guide-packs|seal|chdb|sources|mcp|ddl|mosaic|sealed|audience|receipt|packs\/ops)\.ts$/ }, (args) => {
      if (args.path === "./ddl.ts" && (args.importer.endsWith("/src/chdb.ts") || args.importer.endsWith("\\src\\chdb.ts"))) {
        return { path: "./ddl.js", external: true };
      }
      const isCliModule =
        args.importer.endsWith("/src/cli.ts") ||
        args.importer.endsWith("\\src\\cli.ts") ||
        args.importer.endsWith("/src/dev.ts") ||
        args.importer.endsWith("\\src\\dev.ts") ||
        args.importer.endsWith("/src/explore.ts") ||
        args.importer.endsWith("\\src\\explore.ts") ||
        args.importer.endsWith("/src/audience-cli.ts") ||
        args.importer.endsWith("\\src\\audience-cli.ts");
      if (!isCliModule) return null;
      const mapped = CLI_ROOT_SUBPATHS[args.path];
      return mapped ? { path: mapped, external: true } : null;
    });
  },
};

function emitDeclarations(): void {
  // 1. Copy authoritative contracts as dist/contracts.d.ts (verified on TS 5.0.4 and TS 7.0.2).
  // Append `export {};` so internal non-exported helper types never leak as public exports (#414).
  const contractsSrc = readFileSync(resolve(ROOT, "spec/contracts.ts"), "utf8");
  const contractsDts = /(?:^|\n)export\s*\{\s*\};\s*$/.test(contractsSrc)
    ? contractsSrc
    : `${contractsSrc.trimEnd()}\nexport {};\n`;
  writeFileSync(resolve(DIST, "contracts.d.ts"), contractsDts);

  // 2. Core entry point: `chdf` (exports all contract types + core and folded runtime values).
  writeFileSync(
    resolve(DIST, "index.d.ts"),
    `import type * as C from "./contracts.js";
export type * from "./contracts.js";

export declare class ChdfError extends Error {
  readonly code: C.ErrorCode;
  readonly suggestion: string;
  readonly verb?: number;
  readonly path?: C.NodePath;
  readonly expression?: string;
  readonly server?: { readonly code: number; readonly message: string; readonly queryId: string };
  readonly httpStatus?: number;
  readonly retryable?: boolean;
  readonly estimate?: C.Estimate;
  readonly cause?: unknown;
  constructor(
    code: C.ErrorCode,
    message: string,
    options?: {
      readonly suggestion?: string;
      readonly verb?: number;
      readonly path?: C.NodePath;
      readonly expression?: string;
      readonly server?: { readonly code: number; readonly message: string; readonly queryId: string };
      readonly httpStatus?: number;
      readonly retryable?: boolean;
      readonly estimate?: C.Estimate;
      readonly cause?: unknown;
    },
  );
}

export declare const t: C.TypeSpecs;
export declare const tableRef: typeof C.tableRef;
export declare const count: typeof C.count;
export declare const windowFunnel: typeof C.windowFunnel;
export declare const window: typeof C.window;
export declare const rowNumber: typeof C.rowNumber;
export declare const rank: typeof C.rank;
export declare const denseRank: typeof C.denseRank;
export declare const ntile: typeof C.ntile;
export declare const percentRank: typeof C.percentRank;
export declare const cumeDist: typeof C.cumeDist;
export declare const nthValue: typeof C.nthValue;
export declare const coalesce: typeof C.coalesce;
export declare const greatest: typeof C.greatest;
export declare const least: typeof C.least;
export declare const asc: typeof C.asc;
export declare const desc: typeof C.desc;
export declare const param: C.ParamBuilder;
export declare const canonicalize: typeof C.canonicalize;
export declare const planHash: typeof C.planHash;
export declare const loadPlan: typeof C.loadPlan;
export declare const catalog: typeof C.catalog;
export declare const lit: typeof C.lit;
export declare const ago: typeof C.ago;
export declare const agoDate: typeof C.agoDate;
export declare const now: typeof C.now;
export declare const all: typeof C.all;
export declare const any: typeof C.any;
export declare const concat: typeof C.concat;
export declare const concatWs: typeof C.concatWs;
export declare const when: typeof C.when;
export declare const dictGet: typeof C.dictGet;
export declare const geo: C.GeoBuilders;
export declare const law: typeof C.law;
export declare const rolesOf: typeof C.rolesOf;
export declare const expr: typeof C.expr;
export declare const where: typeof C.where;
export declare const sql: typeof C.sql;
export declare const subquery: typeof C.subquery;
export declare const connect: typeof C.connect;
export declare const connectFromEnv: typeof C.connectFromEnv;
export declare const fn: C.FnNamespace;
export declare const aggFn: C.AggFnNamespace;
export declare const build: C.Builders;
export declare const createModel: typeof C.createModel;
export declare const summarize: typeof C.summarize;
export declare const rollup: typeof C.rollup;
export declare const validateRequest: typeof C.validateRequest;
export declare const safeValidateRequest: typeof C.safeValidateRequest;
export declare const fromRequest: typeof C.fromRequest;
export declare const semanticOverlay: typeof C.semanticOverlay;
export declare const toLocal: typeof C.toLocal;
export declare const toSource: typeof C.toSource;
export declare const parseSource: typeof C.parseSource;
export declare const ts: typeof C.ts;
export declare const exact: typeof C.exact;
export declare const formatSql: typeof C.formatSql;
export declare const encodeCursor: typeof C.encodeCursor;
export declare const decodeCursor: typeof C.decodeCursor;
export declare const fromStandardSchema: typeof C.fromStandardSchema;
export declare const externalTable: typeof C.externalTable;
export declare const cols: C.ColsNamespace;
export declare const camelCasePlugin: typeof C.camelCasePlugin;
export declare const tenantRlsPlugin: typeof C.tenantRlsPlugin;
export declare function wireParams(compiled: C.CompiledQuery): Readonly<Record<string, unknown>>;
`,
  );

  // 3. `chdf/guide`
  writeFileSync(
    resolve(DIST, "guide.d.ts"),
    `import type * as C from "./contracts.js";
export type { FunctionCategory, FunctionDoc, CustomFunctionDoc, CustomDocs, GuideOptions } from "./contracts.js";
export declare const guide: typeof C.guide;
export declare const functionDocs: typeof C.functionDocs;
export declare const lookupDoc: typeof C.lookupDoc;
export declare const searchDocs: typeof C.searchDocs;
export declare const help: typeof C.help;
`,
  );

  // 3b. `chdf/guide/packs`
  mkdirSync(resolve(DIST, "guide"), { recursive: true });
  writeFileSync(
    resolve(DIST, "guide/packs.d.ts"),
    `export interface PackDocEntry {
  readonly summary: string;
  readonly signature: string;
  readonly example?: string;
}

export declare const packDocs: Readonly<Record<string, PackDocEntry>>;
export declare function registerPackDocs(extra?: Readonly<Record<string, PackDocEntry>>): void;
`,
  );

  // 4. `chdf/arrow`
  writeFileSync(
    resolve(DIST, "arrow.d.ts"),
    `import type { ChDtype, ResultColumn, ResultMeta, Table } from "./contracts.js";

export interface ArrowMessageSpan {
  readonly at: number;
  readonly kind: string;
  readonly metaLength: number;
  readonly bodyLength: number;
  readonly next: number;
}

export interface ArrowWalkResult {
  readonly messages: readonly ArrowMessageSpan[];
  readonly end: "eos" | "boundary" | "partial" | "invalid";
  readonly at: number;
}

export interface ArrowFileColumnMeta {
  readonly name: string;
  readonly typeText: string;
  readonly dtype: ChDtype;
  readonly nullable: boolean;
  readonly extension?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface ArrowFileMeta {
  readonly version: number;
  readonly columns: readonly ArrowFileColumnMeta[];
  readonly schemaMetadata?: Readonly<Record<string, string>>;
  readonly dictionaryBatchCount: number;
  readonly recordBatchCount: number;
  readonly numRows: number;
}

export interface ArrowBatchDecoder {
  push(chunk: Uint8Array): readonly Table[];
  finish(): void;
}

export interface ArrowRowCounter {
  push(chunk: Uint8Array): number;
}

export interface ArrowCodec {
  readonly decode: (bytes: Uint8Array, meta: ResultMeta, expected?: readonly ResultColumn[]) => Table;
  readonly decodeFile?: (bytes: Uint8Array, meta: ResultMeta, expected?: readonly ResultColumn[]) => Table;
  readonly encode: (table: Table) => Uint8Array;
  readonly encodeFile?: (table: Table) => Uint8Array;
  readonly checkFraming: (bytes: Uint8Array) => string | null;
  readonly supportsCompression?: (kind: "lz4" | "zstd") => boolean;
  readonly createBatchDecoder?: (meta: ResultMeta, expected?: readonly ResultColumn[]) => ArrowBatchDecoder;
  readonly createRowCounter?: () => ArrowRowCounter;
}

export declare function decompressZstd(src: Uint8Array, expectedSize?: number): Uint8Array;
export declare function walkArrowStream(bytes: Uint8Array): ArrowWalkResult;
export declare function checkArrowFraming(bytes: Uint8Array): string | null;
export declare function decodeArrowStream(bytes: Uint8Array, meta: ResultMeta, expected?: readonly ResultColumn[]): Table;
export declare function decodeArrowFile(bytes: Uint8Array, meta: ResultMeta, expected?: readonly ResultColumn[]): Table;
export declare function readArrowFileMeta(bytes: Uint8Array): ArrowFileMeta;
export declare function encodeArrowStream(table: Table): Uint8Array;
export declare function encodeArrowFile(table: Table): Uint8Array;
export declare function createArrowBatchDecoder(meta: ResultMeta, expected?: readonly ResultColumn[]): ArrowBatchDecoder;
export declare const arrowCodec: ArrowCodec;
`,
  );

  // 5. `chdf/sealed`
  writeFileSync(
    resolve(DIST, "sealed.d.ts"),
    `import type * as C from "./contracts.js";
export type {
  BindValue,
  ChdfStandardSchema,
  CorsOptions,
  DynamicSealedQueries,
  EndpointSpec,
  EndpointSpecInput,
  EndpointTransportOptions,
  InferSealedQueries,
  LegacyEndpointSpec,
  LegacySealManifest,
  ManifestSignature,
  SealManifest,
  SealManifestInput,
  SealedAuthorizeResult,
  SealedCall,
  SealedClient,
  SealedClientOptions,
  SealedDirectEntry,
  SealedEntry,
  SealedGovernance,
  SealedHandlerAuditEvent,
  SealedHandlerOptions,
  SealedOptionSpec,
  SealedQueriesMap,
  SealedQuerySpec,
  SealedRouteEntry,
  SealedStaticEntry,
  SealedViewEntry,
  SignManifestAsyncOptions,
  SignManifestOptions,
  StandardJSONSchemaV1,
  StandardSchemaV1,
  StaticSealBundle,
  StaticSealedClientOptions,
  StaticSealedDataset,
  Transport,
  VerifyManifestOptions,
  VerifyManifestSignatureAsyncOptions,
  VerifyManifestSignatureOptions,
} from "./contracts.js";
export declare const migrateManifest: typeof C.migrateManifest;
export declare const canonicalManifestPayload: typeof C.canonicalManifestPayload;
export declare const signManifest: typeof C.signManifest;
export declare const verifyManifestSignature: typeof C.verifyManifestSignature;
export declare const signManifestAsync: typeof C.signManifestAsync;
export declare const verifyManifestSignatureAsync: typeof C.verifyManifestSignatureAsync;
export declare const verifyManifest: typeof C.verifyManifest;
export declare const bindSealedParams: typeof C.bindSealedParams;
export declare const createEndpointTransport: typeof C.createEndpointTransport;
export declare const createSealedClient: typeof C.createSealedClient;
export declare const createStaticSealedClient: <M extends C.SealedQueriesMap = C.DynamicSealedQueries>(
  bundle: C.StaticSealBundle | string,
  options?: C.StaticSealedClientOptions,
) => C.SealedClient<M>;
export declare const createSealedHandler: typeof C.createSealedHandler;
export declare const encodeCursor: typeof C.encodeCursor;
export declare const decodeCursor: typeof C.decodeCursor;
`,
  );

  // 6. `chdf/seal`
  writeFileSync(
    resolve(DIST, "seal.d.ts"),
    `import type * as C from "./contracts.js";
export type {
  AnyFrame,
  BackfillPartitionSpec,
  BackfillStep,
  BackfillSynthesisOptions,
  BackfillSynthesisResult,
  Catalog,
  EndpointSpec,
  ManifestSignature,
  MvRefreshOptions,
  MvSynthesisOptions,
  MvSynthesisResult,
  ParameterOptions,
  SealedGovernance,
  SealedTypesOptions,
  SealManifest,
  SealManifestInput,
  SealOptions,
  SealOutput,
  SealTarget,
  SealTargetOutput,
  SealableQuery,
} from "./contracts.js";

export type LineageInput = C.AnyFrame | { readonly irVersion: string; readonly root: { readonly kind: string; readonly [k: string]: unknown }; readonly quantize?: unknown } | { readonly kind: string; readonly [k: string]: unknown };

export interface LineageSource {
  readonly kind: "table" | "view" | "inline" | "rawQuery";
  readonly id: string;
  readonly database?: string;
  readonly table?: string;
  readonly final?: boolean;
  readonly columnsRead: readonly string[];
}

export interface ColumnProvenance {
  readonly source: string;
  readonly column: string;
  readonly transform?: string;
}

export interface LineageFilterRef {
  readonly stage: "filter" | "join" | "aggWhere";
  readonly columns: readonly { readonly source: string; readonly column: string }[];
  readonly expression: string;
}

export interface LineageJoinRef {
  readonly kind: "join" | "asofJoin";
  readonly how: string;
  readonly leftSources: readonly string[];
  readonly rightSources: readonly string[];
  readonly on: readonly string[];
  readonly time?: readonly [string, string];
  readonly hasWhere: boolean;
}

export interface LineageMeasureRef {
  readonly name: string;
  readonly kernels: readonly string[];
  readonly inputs: readonly ColumnProvenance[];
}

export interface LineageAggregationRef {
  readonly groupKeys: readonly string[];
  readonly bucketOn?: readonly { readonly source: string; readonly column: string }[];
  readonly measures: readonly LineageMeasureRef[];
  readonly modifier?: "rollup" | "cube";
}

export interface PlanLineage {
  readonly planHash: string;
  readonly tables: readonly LineageSource[];
  readonly columns: Readonly<Record<string, readonly ColumnProvenance[]>>;
  readonly filters: readonly LineageFilterRef[];
  readonly joins: readonly LineageJoinRef[];
  readonly aggregations: readonly LineageAggregationRef[];
  readonly hasRaw: boolean;
  readonly parameters: readonly string[];
}

export type PlanDiffClassification = "identical" | "non-breaking" | "breaking";

export interface ColumnTypeChange {
  readonly column: string;
  readonly before: string;
  readonly after: string;
}

export interface PlanDiffResult {
  readonly classification: PlanDiffClassification;
  readonly hashBefore: string;
  readonly hashAfter: string;
  readonly hashChanged: boolean;
  readonly addedColumns: readonly string[];
  readonly removedColumns: readonly string[];
  readonly changedTypes: readonly ColumnTypeChange[];
  readonly changedFilters: readonly string[];
  readonly changedJoins: readonly string[];
  readonly changedOrder: boolean;
  readonly orderBefore: readonly string[];
  readonly orderAfter: readonly string[];
  readonly changedSources: readonly string[];
  readonly sourcesBefore: readonly string[];
  readonly sourcesAfter: readonly string[];
  readonly summary: string;
}

export interface TableDiffOptions {
  readonly keys: readonly string[];
  readonly columns?: readonly string[];
  readonly sampleLimit?: number;
  readonly signal?: AbortSignal;
}

export interface TableDiffSample {
  readonly kind: "onlyInLeft" | "onlyInRight" | "valueDiff";
  readonly keys: Readonly<Record<string, unknown>>;
  readonly leftHash?: string;
  readonly rightHash?: string;
}

export interface TableDiffResult {
  readonly equal: boolean;
  readonly onlyInLeft: number;
  readonly onlyInRight: number;
  readonly valueDiffs: number;
  readonly rowCountLeft: number;
  readonly rowCountRight: number;
  readonly sql: string;
  readonly samples?: readonly TableDiffSample[];
}

export type TableDiffSide = C.AnyFrame | string;

export interface TableDiffConnection {
  queryAsync?(sql: string, opts?: { readonly format?: string }): Promise<unknown>;
  query?(sql: string, format?: string): unknown;
}

export type MvLatencyGuardSpec =
  | C.MvSynthesisResult
  | {
      readonly viewSelectSql: string;
      readonly targetTable?: string;
      readonly settings?: Readonly<Record<string, string | number | boolean>>;
    };

export type MvLatencyGuardSample =
  | readonly Readonly<Record<string, unknown>>[]
  | { readonly sql: string; readonly params?: readonly C.BoundParam[] }
  | string;

export interface MvLatencyGuardLimits {
  readonly maxRows?: number;
  readonly maxElapsedMs?: number;
  readonly maxThreads?: number;
  readonly throwOnViolation?: boolean;
  readonly signal?: AbortSignal;
}

export interface MvLatencyGuardResult {
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly rowsEvaluated: number;
  readonly maxRows: number;
  readonly maxElapsedMs: number;
  readonly maxThreads: number;
  readonly violations: readonly string[];
}

export interface MvVdeOptions extends Omit<C.MvSynthesisOptions, "tableName" | "viewName"> {
  readonly name: string;
  readonly alias?: string;
  readonly previousHash?: string;
  readonly retireHashes?: readonly string[];
}

export interface MvVdePlan {
  readonly name: string;
  readonly alias: string;
  readonly database: string;
  readonly hash: string;
  readonly hash8: string;
  readonly versionedTable: string;
  readonly versionedView: string;
  readonly fqVersionedTable: string;
  readonly fqVersionedView: string;
  readonly fqAliasView: string;
  readonly tableDdl: string;
  readonly viewDdl: string;
  readonly promoteSql: string;
  readonly rollbackSql: string | undefined;
  readonly cleanupSql: readonly string[];
  readonly statements: readonly string[];
  readonly mv: C.MvSynthesisResult;
}

export declare const seal: typeof C.seal;
export declare const pruneHashes: typeof C.pruneHashes;
export declare const synthesizeMv: typeof C.synthesizeMv;
export declare const synthesizeBackfill: typeof C.synthesizeBackfill;
export declare const sealedTypesOf: typeof C.sealedTypesOf;
export declare function lineageOf(frameOrIr: LineageInput): PlanLineage;
export declare function planDiff(before: LineageInput, after: LineageInput): PlanDiffResult;
export declare function tableDiff(
  conn: unknown,
  left: TableDiffSide,
  right: TableDiffSide,
  options: TableDiffOptions,
): Promise<TableDiffResult>;
export declare function checkMvLatencyGuard(
  conn: unknown,
  mvSpec: MvLatencyGuardSpec,
  sampleRows: MvLatencyGuardSample,
  limits?: MvLatencyGuardLimits,
): Promise<MvLatencyGuardResult>;
export declare const planMvVde: (mvFrame: C.AnyFrame, options: MvVdeOptions) => MvVdePlan;

export type IncrementalizationEngine =
  | "clickhouse-incremental-mv"
  | "clickhouse-refreshable-mv"
  | "feldera-dbsp";

export type IncrementalizationPreference =
  | "auto"
  | "clickhouse-incremental"
  | "clickhouse-refreshable"
  | "feldera-dbsp";

export type StatefulFeature =
  | "join"
  | "semiJoin"
  | "antiJoin"
  | "asofJoin"
  | "window"
  | "shift"
  | "latestBy"
  | "dedup"
  | "qualify"
  | "distinct"
  | "resample"
  | "union"
  | "sort"
  | "limit"
  | "limitBy"
  | "explode"
  | "unpivot"
  | "subquery"
  | "inSubquery"
  | "rollup"
  | "cube"
  | "nestedAggregate";

export interface InferredLateness {
  readonly column?: string;
  readonly seconds: number;
  readonly intervalSql: string;
  readonly source: "override" | "role.lateness" | "role.eventTime" | "role.recordedAt" | "role.knownAt" | "default";
  readonly role?: "eventTime" | "knownAt" | "recordedAt";
}

export interface IncrementalizationBlocker {
  readonly engine: IncrementalizationEngine;
  readonly code: string;
  readonly reason: string;
}

export type FelderaConnectorSpec =
  | string
  | Readonly<Record<string, unknown>>
  | readonly Readonly<Record<string, unknown>>[];

export interface FelderaSqlOptions {
  readonly viewName?: string;
  readonly lateness?: string | number | C.FixedDuration;
  readonly latenessColumn?: string;
  readonly connectors?: Readonly<Record<string, FelderaConnectorSpec>>;
  readonly catalog?: C.Catalog<any, any>;
  readonly materialize?: boolean;
}

export interface FelderaTableDdl {
  readonly sourceKey: string;
  readonly database: string;
  readonly table: string;
  readonly name: string;
  readonly latenessColumn?: string;
  readonly latenessInterval?: string;
  readonly ddl: string;
}

export interface FelderaSqlProgram {
  readonly dialect: "feldera-calcite-ansi";
  readonly planHash: string;
  readonly viewName: string;
  readonly tables: readonly FelderaTableDdl[];
  readonly viewDdl: string;
  readonly statements: readonly string[];
  readonly sql: string;
  readonly inferredLateness: InferredLateness;
  readonly warnings: readonly string[];
}

export interface IncrementalizationOptions {
  readonly prefer?: IncrementalizationPreference;
  readonly lateness?: string | number | C.FixedDuration;
  readonly latenessColumn?: string;
  readonly database?: string;
  readonly tableName?: string;
  readonly viewName?: string;
  readonly refresh?: C.MvRefreshOptions;
  readonly partitionBy?: string | readonly string[];
  readonly orderBy?: readonly string[];
  readonly catalog?: C.Catalog<any, any>;
  readonly onCluster?: string;
  readonly populateAtomically?: boolean;
  readonly connectors?: Readonly<Record<string, FelderaConnectorSpec>>;
}

export interface IncrementalizationPlan {
  readonly route: IncrementalizationEngine;
  readonly planHash: string;
  readonly preferred: IncrementalizationPreference;
  readonly detectedFeatures: readonly StatefulFeature[];
  readonly reasons: readonly string[];
  readonly blockers: readonly IncrementalizationBlocker[];
  readonly inferredLateness: InferredLateness;
  readonly clickhouseMvSql?: string;
  readonly clickhouseMv?: C.MvSynthesisResult;
  readonly felderaSql?: string;
  readonly felderaProgram?: FelderaSqlProgram;
}

export declare const planIncrementalization: (
  frame: C.AnyFrame,
  options?: IncrementalizationOptions,
) => IncrementalizationPlan;
export declare const emitFelderaSql: (
  frame: C.AnyFrame,
  options?: FelderaSqlOptions,
) => FelderaSqlProgram;
`,
  );

  // 7. `chdf/packs/{qf,otel,macro,futures,analytics,genai,ops}` (auto-generated from src/packs/*.ts with JSDoc preserved)
  emitPackDeclarations();

  // 8. `chdf/ts-plugin`
  writeFileSync(
    resolve(DIST, "ts-plugin.d.ts"),
    `import type * as ts from "typescript";

export interface ChdfPluginConfig {
  readonly catalog?: string;
  readonly projectRoot?: string;
  readonly disableHoverSimplification?: boolean;
  readonly disableFormulaDiagnostics?: boolean;
  readonly inlayHints?: boolean;
}

export interface FormulaColumnInfo {
  readonly name: string;
  readonly typeText: string;
  readonly symbol?: ts.Symbol;
}

export interface FormulaDiagnostic {
  readonly code: number;
  readonly message: string;
  readonly start: number;
  readonly length: number;
  readonly replacement?: { readonly title: string; readonly newText: string; readonly spanStart?: number; readonly spanLength?: number };
}

export type SemanticHoverInfo =
  | {
      readonly kind: "table";
      readonly columns: readonly FormulaColumnInfo[];
      readonly measures: readonly string[];
      readonly dimensions: readonly string[];
    }
  | {
      readonly kind: "model";
      readonly tables: readonly {
        readonly name: string;
        readonly columns: number;
        readonly measures: number;
        readonly dimensions: number;
      }[];
    };

export declare const CHDF_DIAG_FORMULA_SYNTAX: 98001;
export declare const CHDF_DIAG_FORMULA_REDUCTION_IN_WHERE: 98002;
export declare const CHDF_DIAG_FORMULA_UNKNOWN_COLUMN: 98003;
export declare const KNOWN_SCALAR_FN_DOCS: Readonly<Record<string, string>>;
export declare const KNOWN_AGG_FN_DOCS: Readonly<Record<string, string>>;

export declare function simplifyChdfQuickInfo(
  rawDisplay: string,
  symbolName: string,
  existingDocs: string,
  frameColumns?: readonly FormulaColumnInfo[],
  semanticInfo?: SemanticHoverInfo,
): { readonly display: string; readonly docs: string } | null;

export declare function analyzeFormulaTemplate(
  tagKind: "expr" | "where",
  segments: { readonly strings: readonly string[]; readonly segmentStarts: readonly number[] },
  columns: readonly FormulaColumnInfo[],
  tagStart?: number,
): FormulaDiagnostic[];

export declare function getFormulaCompletions(
  tsLib: typeof ts,
  tagKind: "expr" | "where",
  columns: readonly FormulaColumnInfo[],
  replacementSpan?: ts.TextSpan,
): ts.CompletionEntry[];

export declare function getFnCompletions(
  tsLib: typeof ts,
  kind: "scalar" | "aggregate",
  catalogFns?: { readonly scalar: readonly string[]; readonly aggregate: readonly string[] } | null,
): ts.CompletionEntry[];

export declare function createChdfLanguageServiceProxy(
  tsLib: typeof ts,
  ls: ts.LanguageService,
  config?: ChdfPluginConfig,
  projectRoot?: string,
): ts.LanguageService;

export declare function init(modules: { readonly typescript: typeof ts }): {
  create(info: {
    readonly languageService: ts.LanguageService;
    readonly config?: ChdfPluginConfig;
    readonly project?: { getCurrentDirectory?(): string };
  }): ts.LanguageService;
};
export default init;
`,
  );

  // 9. `chdf/chdb`
  writeFileSync(
    resolve(DIST, "chdb.d.ts"),
    `import type {
  CatalogSnapshot,
  CatalogTypes,
  CompiledQuery,
  ConnectOptions,
  Connection,
  DynamicCatalog,
  DynamicSchema,
  ExecOptions,
  ExecResult,
  ExecStatement,
  Frame,
  InferredInlineSchema,
  InlineRowOf,
  RoleOverlayInput,
  Schema,
  SchemaOfSpec,
  SchemaSpec,
  Table,
  TableName,
  Transport,
  WriteOptions,
} from "./contracts.js";
import type { SeedCatalogOptions, SeedCatalogResult } from "./ddl.js";
import type {
  FileSourceOptions,
  IcebergS3SourceOptions,
  LakeSourceOptions,
  MysqlSourceOptions,
  PostgresSourceOptions,
  R2SourceOptions,
  S3SourceOptions,
  S3VirtualColumnsSpec,
  SqliteSourceOptions,
  UrlSourceOptions,
} from "./sources.js";

export interface ChdbStreamChunkLike {
  raw(): Uint8Array;
}

export interface ChdbQueryStreamLike extends AsyncIterable<ChdbStreamChunkLike> {
  readonly closed: boolean;
  cancel(): void;
}

export interface ChdbSessionLike {
  query(sql: string, format?: string): string;
  queryBind?(sql: string, params: Record<string, unknown>, format?: string): string;
  queryAsync(sql: string, opts?: { readonly format?: string; readonly signal?: AbortSignal }): Promise<{
    bytes(): Uint8Array;
    readonly elapsed: number;
    readonly rowsRead: number;
    readonly bytesRead: number;
  }>;
  queryBindAsync(
    sql: string,
    params: Record<string, unknown>,
    opts?: { readonly format?: string; readonly signal?: AbortSignal },
  ): Promise<{
    bytes(): Uint8Array;
    readonly elapsed: number;
    readonly rowsRead: number;
    readonly bytesRead: number;
  }>;
  queryStream?(sql: string, opts?: { readonly format?: string; readonly signal?: AbortSignal }): ChdbQueryStreamLike;
  queryStreamBind?(
    sql: string,
    params: Record<string, unknown>,
    opts?: { readonly format?: string; readonly signal?: AbortSignal },
  ): ChdbQueryStreamLike;
  insert?(params: {
    readonly table: string;
    readonly values: Uint8Array | string;
    readonly format: "JSONEachRow";
    readonly columns?: readonly string[];
    readonly settings?: Readonly<Record<string, string | number | boolean>>;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly rowsWritten: number;
    readonly bytesWritten?: number;
    readonly bytesSent?: number;
    readonly elapsed: number;
  }>;
  close?(): void;
  cleanup?(): void;
}

export interface ChdbArrowColumnInput {
  readonly name: string;
  readonly type: "Int32" | "Int64" | "Float64" | "Bool" | "String";
  readonly data: Int32Array | BigInt64Array | Float64Array | readonly boolean[] | readonly string[];
  readonly nulls?: readonly boolean[] | null;
}

export interface ChdbArrowTableHandleLike {
  close(): void;
  refresh?(): void;
}

export interface ChdbModuleLike {
  readonly Session: new (path?: string) => ChdbSessionLike;
  readonly registerArrowTable?: (
    name: string,
    columns: readonly ChdbArrowColumnInput[],
    opts?: { readonly session?: ChdbSessionLike },
  ) => ChdbArrowTableHandleLike;
}

export interface ChdbTransportOptions {
  readonly path?: string;
  readonly database?: string;
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  readonly chdbModule?: ChdbModuleLike;
}

export interface ChdbTransport extends Transport {
  exec(statement: string, params?: Readonly<Record<string, unknown>>): Promise<void>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface ConnectLocalOptions extends Omit<ConnectOptions, "url" | "transport" | "auth"> {
  readonly path?: string;
  readonly chdbModule?: ChdbModuleLike;
}

export interface LoadTableOptions<Spec extends SchemaSpec | undefined = undefined> {
  readonly database?: string;
  readonly replace?: boolean;
  readonly columns?: Spec;
}

export type LocalConnection<C extends CatalogTypes = DynamicCatalog> = {
  annotate(overlays: readonly RoleOverlayInput[]): LocalConnection<C>;
  observe(
    tables: readonly TableName[],
    options?: ExecOptions & { readonly columns?: readonly string[] },
  ): Promise<LocalConnection<C>>;
  exec(statement: string, params?: Readonly<Record<string, unknown>>): Promise<void>;
  exec(statement: CompiledQuery | ExecStatement, options?: WriteOptions): Promise<ExecResult>;
  file<S extends Schema = DynamicSchema>(path: string, options?: FileSourceOptions<undefined>): Promise<Frame<S>>;
  file<Spec extends SchemaSpec>(path: string, options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  file<Spec extends SchemaSpec>(path: string, options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  s3<S extends Schema = DynamicSchema>(options: S3SourceOptions<undefined>): Promise<Frame<S>>;
  s3<Spec extends SchemaSpec>(options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  s3<Spec extends SchemaSpec>(options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  s3<S extends Schema = DynamicSchema>(url: string, options?: Omit<S3SourceOptions<undefined>, "url">): Promise<Frame<S>>;
  s3<Spec extends SchemaSpec>(url: string, options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  s3<Spec extends SchemaSpec>(url: string, options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  r2<S extends Schema = DynamicSchema>(options: R2SourceOptions<undefined>): Promise<Frame<S>>;
  r2<Spec extends SchemaSpec>(options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  r2<Spec extends SchemaSpec>(options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  url<S extends Schema = DynamicSchema>(targetUrl: string, options?: UrlSourceOptions<undefined>): Promise<Frame<S>>;
  url<Spec extends SchemaSpec>(targetUrl: string, options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  url<Spec extends SchemaSpec>(targetUrl: string, options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  sqlite<S extends Schema = DynamicSchema>(path: string, table: string, options?: SqliteSourceOptions<undefined>): Promise<Frame<S>>;
  sqlite<Spec extends SchemaSpec>(path: string, table: string, options: SqliteSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  postgres<S extends Schema = DynamicSchema>(options: PostgresSourceOptions<undefined>): Promise<Frame<S>>;
  postgres<Spec extends SchemaSpec>(options: PostgresSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  mysql<S extends Schema = DynamicSchema>(options: MysqlSourceOptions<undefined>): Promise<Frame<S>>;
  mysql<Spec extends SchemaSpec>(options: MysqlSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  iceberg<S extends Schema = DynamicSchema>(options: LakeSourceOptions<undefined>): Promise<Frame<S>>;
  iceberg<Spec extends SchemaSpec>(options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  icebergS3<S extends Schema = DynamicSchema>(options: IcebergS3SourceOptions<undefined>): Promise<Frame<S>>;
  icebergS3<Spec extends SchemaSpec>(options: IcebergS3SourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  deltaLake<S extends Schema = DynamicSchema>(options: LakeSourceOptions<undefined>): Promise<Frame<S>>;
  deltaLake<Spec extends SchemaSpec>(options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  refresh(): Promise<void>;
  seedCatalog(snapshot: CatalogSnapshot, options?: SeedCatalogOptions): Promise<SeedCatalogResult>;
  loadTable<S extends Schema>(
    name: string,
    table: Table<S>,
    options?: Omit<LoadTableOptions<undefined>, "columns">,
  ): Promise<Frame<S>>;
  loadTable<Spec extends SchemaSpec>(
    name: string,
    rows: readonly InlineRowOf<Spec>[],
    options: LoadTableOptions<Spec> & { readonly columns: Spec },
  ): Promise<Frame<SchemaOfSpec<Spec>>>;
  loadTable<Row extends object>(
    name: string,
    rows: readonly Row[],
    options?: Omit<LoadTableOptions<undefined>, "columns">,
  ): Promise<Frame<InferredInlineSchema<Row>>>;
  [Symbol.asyncDispose](): Promise<void>;
} & Connection<C>;

export declare function createChdbTransport(options?: ChdbTransportOptions): ChdbTransport;
export declare function connectLocal<C extends CatalogTypes = DynamicCatalog>(
  path: string,
  options?: Omit<ConnectLocalOptions, "path">,
): Promise<LocalConnection<C>>;
export declare function connectLocal<C extends CatalogTypes = DynamicCatalog>(
  options?: ConnectLocalOptions,
): Promise<LocalConnection<C>>;
`,
  );

  // 10. `chdf/sources`
  writeFileSync(
    resolve(DIST, "sources.d.ts"),
    `import type {
  AnyConnection,
  CatalogSnapshot,
  DynamicSchema,
  Frame,
  ResultColumn,
  RoleOverlay,
  Roles,
  Schema,
  SchemaOfSpec,
  SchemaSpec,
  TableSemanticsOverlay,
  TypeSpecs,
} from "./contracts.js";

export type SourceKind = "file" | "url" | "s3" | "sqlite" | "postgres" | "mysql" | "iceberg" | "icebergS3" | "deltaLake";

export type ExternalAuth =
  | { readonly kind: "namedCollection"; readonly name: string }
  | { readonly kind: "iamRole"; readonly roleArn: string; readonly externalId?: string }
  | { readonly kind: "nosign" }
  | { readonly kind: "hostChain" }
  | { readonly kind: "staticKeys"; readonly accessKeyId: string; readonly secretAccessKey: string };

export type ObjectFormat =
  | "Parquet"
  | "ParquetMetadata"
  | "CSV"
  | "CSVWithNames"
  | "JSONEachRow"
  | "NDJSON"
  | "Arrow"
  | "ORC"
  | "Avro"
  | "TabSeparatedWithNames"
  | "Native"
  | (string & {});

export type IcebergTimeTravel =
  | { readonly snapshotId: string | bigint; readonly timestampMs?: never }
  | { readonly timestampMs: number | Date; readonly snapshotId?: never };

export type R2Jurisdiction = "eu" | "fedramp";

export type S3VirtualColumnsSpec = {
  readonly _path: TypeSpecs["String"];
  readonly _file: TypeSpecs["String"];
  readonly _size: TypeSpecs["UInt64"];
  readonly _time: ReturnType<TypeSpecs["DateTime"]>;
  readonly _etag: TypeSpecs["String"];
};

export declare const S3_VIRTUAL_COLUMNS: S3VirtualColumnsSpec;

export interface SourceDescriptor {
  readonly kind: SourceKind;
  readonly sql: string;
  readonly displaySql: string;
  readonly format?: string;
  readonly compression?: string;
  readonly settings?: readonly (readonly [string, string])[];
  readonly advisory?: string;
  readonly hasStaticKeys?: boolean;
}

export interface OpenSourceOptions<Spec extends SchemaSpec | undefined = undefined> {
  readonly columns?: Spec;
  readonly signal?: AbortSignal;
}

export interface FileSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  readonly format?: ObjectFormat;
  readonly structure?: string;
  readonly compression?: string;
  readonly includeVirtualColumns?: boolean;
}

export interface UrlSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends FileSourceOptions<Spec> {
  readonly headers?: Readonly<Record<string, string>>;
}

export interface S3SourceOptions<Spec extends SchemaSpec | undefined = undefined> extends FileSourceOptions<Spec> {
  readonly auth?: ExternalAuth;
  readonly namedCollection?: string;
  readonly url?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly nosign?: boolean;
  readonly hivePartitioning?: boolean;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

export interface R2SourceOptions<Spec extends SchemaSpec | undefined = undefined> extends Omit<S3SourceOptions<Spec>, "url"> {
  readonly accountId: string;
  readonly bucket: string;
  readonly key: string;
  readonly jurisdiction?: R2Jurisdiction;
}

export interface S3TablesOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  readonly database: string;
  readonly namespace: string;
  readonly table: string;
  readonly enableTableNamespaces?: boolean;
  readonly partitionPruning?: boolean;
  readonly timeTravel?: IcebergTimeTravel;
}

export interface CatalogTableOptions<Spec extends SchemaSpec | undefined = undefined> extends S3TablesOptions<Spec> {}

export interface S3TablesCatalogDDLOptions {
  readonly database: string;
  readonly region: string;
  readonly warehouseArn: string;
  readonly includeAllowSettings?: boolean;
  readonly allowInserts?: boolean;
}

export interface SqliteSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {}

export interface PostgresSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  readonly namedCollection?: string;
  readonly host?: string;
  readonly database?: string;
  readonly table: string;
  readonly user?: string;
  readonly password?: string;
  readonly schema?: string;
}

export interface MysqlSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  readonly namedCollection?: string;
  readonly host?: string;
  readonly database?: string;
  readonly table: string;
  readonly user?: string;
  readonly password?: string;
}

export interface LakeSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  readonly auth?: ExternalAuth;
  readonly namedCollection?: string;
  readonly url?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly nosign?: boolean;
  readonly format?: string;
}

export interface IcebergS3SourceOptions<Spec extends SchemaSpec | undefined = undefined> extends LakeSourceOptions<Spec> {
  readonly partitionPruning?: boolean;
  readonly timeTravel?: IcebergTimeTravel;
}

export declare function detectFileFormat(pathOrUrl: string): { readonly format?: string; readonly compression?: string };
export declare function redactSourceSql(sqlText: string, secrets?: readonly (string | undefined)[]): string;
export declare function fileExpr(path: string, options?: FileSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function urlExpr(url: string, options?: UrlSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function s3Expr(options: S3SourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function s3Expr(url: string, options?: Omit<S3SourceOptions<SchemaSpec | undefined>, "url">): SourceDescriptor;
export declare function r2Expr(options: R2SourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function sqliteExpr(path: string, table: string): SourceDescriptor;
export declare function postgresExpr(options: PostgresSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function mysqlExpr(options: MysqlSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function icebergExpr(options: LakeSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function icebergS3Expr(options: IcebergS3SourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function deltaLakeExpr(options: LakeSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function s3TablesCatalogDDL(options: S3TablesCatalogDDLOptions): string;

export declare function frameFromSource<S extends Schema = DynamicSchema>(source: SourceDescriptor, options?: { readonly columns?: undefined; readonly includeVirtualColumns?: false }): Frame<S>;
export declare function frameFromSource<Spec extends SchemaSpec>(source: SourceDescriptor, options: { readonly columns: Spec; readonly includeVirtualColumns?: false }): Frame<SchemaOfSpec<Spec>>;
export declare function frameFromSource<Spec extends SchemaSpec>(source: SourceDescriptor, options: { readonly columns: Spec; readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export declare function frameFromSource(source: SourceDescriptor, options: { readonly columns?: undefined; readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;

export declare function describeSource(conn: AnyConnection, source: SourceDescriptor, signal?: AbortSignal): Promise<readonly ResultColumn[]>;

export declare function openSource<S extends Schema = DynamicSchema>(conn: AnyConnection, source: SourceDescriptor, options?: OpenSourceOptions<undefined> & { readonly includeVirtualColumns?: boolean }): Promise<Frame<S>>;
export declare function openSource<Spec extends SchemaSpec>(conn: AnyConnection, source: SourceDescriptor, options: OpenSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
export declare function openSource<Spec extends SchemaSpec>(conn: AnyConnection, source: SourceDescriptor, options: OpenSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;

export declare function file<S extends Schema = DynamicSchema>(path: string, options?: FileSourceOptions<undefined> & { readonly includeVirtualColumns?: false }): Frame<S>;
export declare function file<Spec extends SchemaSpec>(path: string, options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Frame<SchemaOfSpec<Spec>>;
export declare function file<Spec extends SchemaSpec>(path: string, options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export declare function file(path: string, options: FileSourceOptions<undefined> & { readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;
export declare function file<S extends Schema = DynamicSchema>(conn: AnyConnection, path: string, options?: FileSourceOptions<undefined>): Promise<Frame<S>>;
export declare function file<Spec extends SchemaSpec>(conn: AnyConnection, path: string, options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
export declare function file<Spec extends SchemaSpec>(conn: AnyConnection, path: string, options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;

export declare function url<S extends Schema = DynamicSchema>(targetUrl: string, options?: UrlSourceOptions<undefined> & { readonly includeVirtualColumns?: false }): Frame<S>;
export declare function url<Spec extends SchemaSpec>(targetUrl: string, options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Frame<SchemaOfSpec<Spec>>;
export declare function url<Spec extends SchemaSpec>(targetUrl: string, options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export declare function url(targetUrl: string, options: UrlSourceOptions<undefined> & { readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;
export declare function url<S extends Schema = DynamicSchema>(conn: AnyConnection, targetUrl: string, options?: UrlSourceOptions<undefined>): Promise<Frame<S>>;
export declare function url<Spec extends SchemaSpec>(conn: AnyConnection, targetUrl: string, options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
export declare function url<Spec extends SchemaSpec>(conn: AnyConnection, targetUrl: string, options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;

export declare function s3<S extends Schema = DynamicSchema>(options: S3SourceOptions<undefined> & { readonly includeVirtualColumns?: false }): Frame<S>;
export declare function s3<Spec extends SchemaSpec>(options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Frame<SchemaOfSpec<Spec>>;
export declare function s3<Spec extends SchemaSpec>(options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export declare function s3(options: S3SourceOptions<undefined> & { readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;
export declare function s3<S extends Schema = DynamicSchema>(url: string, options?: Omit<S3SourceOptions<undefined>, "url"> & { readonly includeVirtualColumns?: false }): Frame<S>;
export declare function s3<Spec extends SchemaSpec>(url: string, options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Frame<SchemaOfSpec<Spec>>;
export declare function s3<Spec extends SchemaSpec>(url: string, options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export declare function s3(url: string, options: Omit<S3SourceOptions<undefined>, "url"> & { readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;
export declare function s3<S extends Schema = DynamicSchema>(conn: AnyConnection, options: S3SourceOptions<undefined>): Promise<Frame<S>>;
export declare function s3<Spec extends SchemaSpec>(conn: AnyConnection, options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
export declare function s3<Spec extends SchemaSpec>(conn: AnyConnection, options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
export declare function s3<S extends Schema = DynamicSchema>(conn: AnyConnection, url: string, options?: Omit<S3SourceOptions<undefined>, "url">): Promise<Frame<S>>;
export declare function s3<Spec extends SchemaSpec>(conn: AnyConnection, url: string, options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
export declare function s3<Spec extends SchemaSpec>(conn: AnyConnection, url: string, options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;

export declare function r2<S extends Schema = DynamicSchema>(options: R2SourceOptions<undefined> & { readonly includeVirtualColumns?: false }): Frame<S>;
export declare function r2<Spec extends SchemaSpec>(options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Frame<SchemaOfSpec<Spec>>;
export declare function r2<Spec extends SchemaSpec>(options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export declare function r2(options: R2SourceOptions<undefined> & { readonly includeVirtualColumns: true }): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;
export declare function r2<S extends Schema = DynamicSchema>(conn: AnyConnection, options: R2SourceOptions<undefined>): Promise<Frame<S>>;
export declare function r2<Spec extends SchemaSpec>(conn: AnyConnection, options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
export declare function r2<Spec extends SchemaSpec>(conn: AnyConnection, options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;

export declare function s3Tables<S extends Schema = DynamicSchema>(options: S3TablesOptions<undefined>): Frame<S>;
export declare function s3Tables<Spec extends SchemaSpec>(options: S3TablesOptions<Spec> & { readonly columns: Spec }): Frame<SchemaOfSpec<Spec>>;
export declare function s3Tables<S extends Schema = DynamicSchema>(conn: AnyConnection, options: S3TablesOptions<undefined>): Promise<Frame<S>>;
export declare function s3Tables<Spec extends SchemaSpec>(conn: AnyConnection, options: S3TablesOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function catalogTable<S extends Schema = DynamicSchema>(options: CatalogTableOptions<undefined>): Frame<S>;
export declare function catalogTable<Spec extends SchemaSpec>(options: CatalogTableOptions<Spec> & { readonly columns: Spec }): Frame<SchemaOfSpec<Spec>>;
export declare function catalogTable<S extends Schema = DynamicSchema>(conn: AnyConnection, options: CatalogTableOptions<undefined>): Promise<Frame<S>>;
export declare function catalogTable<Spec extends SchemaSpec>(conn: AnyConnection, options: CatalogTableOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function icebergS3<S extends Schema = DynamicSchema>(options: IcebergS3SourceOptions<undefined>): Frame<S>;
export declare function icebergS3<Spec extends SchemaSpec>(options: IcebergS3SourceOptions<Spec> & { readonly columns: Spec }): Frame<SchemaOfSpec<Spec>>;
export declare function icebergS3<S extends Schema = DynamicSchema>(conn: AnyConnection, options: IcebergS3SourceOptions<undefined>): Promise<Frame<S>>;
export declare function icebergS3<Spec extends SchemaSpec>(conn: AnyConnection, options: IcebergS3SourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function sqlite<S extends Schema = DynamicSchema>(path: string, table: string, options?: SqliteSourceOptions<undefined>): Frame<S>;
export declare function sqlite<Spec extends SchemaSpec>(path: string, table: string, options: SqliteSourceOptions<Spec> & { readonly columns: Spec }): Frame<SchemaOfSpec<Spec>>;
export declare function sqlite<S extends Schema = DynamicSchema>(conn: AnyConnection, path: string, table: string, options?: SqliteSourceOptions<undefined>): Promise<Frame<S>>;
export declare function sqlite<Spec extends SchemaSpec>(conn: AnyConnection, path: string, table: string, options: SqliteSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function postgres<S extends Schema = DynamicSchema>(options: PostgresSourceOptions<undefined>): Frame<S>;
export declare function postgres<Spec extends SchemaSpec>(options: PostgresSourceOptions<Spec> & { readonly columns: Spec }): Frame<SchemaOfSpec<Spec>>;
export declare function postgres<S extends Schema = DynamicSchema>(conn: AnyConnection, options: PostgresSourceOptions<undefined>): Promise<Frame<S>>;
export declare function postgres<Spec extends SchemaSpec>(conn: AnyConnection, options: PostgresSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function mysql<S extends Schema = DynamicSchema>(options: MysqlSourceOptions<undefined>): Frame<S>;
export declare function mysql<Spec extends SchemaSpec>(options: MysqlSourceOptions<Spec> & { readonly columns: Spec }): Frame<SchemaOfSpec<Spec>>;
export declare function mysql<S extends Schema = DynamicSchema>(conn: AnyConnection, options: MysqlSourceOptions<undefined>): Promise<Frame<S>>;
export declare function mysql<Spec extends SchemaSpec>(conn: AnyConnection, options: MysqlSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function iceberg<S extends Schema = DynamicSchema>(options: LakeSourceOptions<undefined>): Frame<S>;
export declare function iceberg<Spec extends SchemaSpec>(options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Frame<SchemaOfSpec<Spec>>;
export declare function iceberg<S extends Schema = DynamicSchema>(conn: AnyConnection, options: LakeSourceOptions<undefined>): Promise<Frame<S>>;
export declare function iceberg<Spec extends SchemaSpec>(conn: AnyConnection, options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function deltaLake<S extends Schema = DynamicSchema>(options: LakeSourceOptions<undefined>): Frame<S>;
export declare function deltaLake<Spec extends SchemaSpec>(options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Frame<SchemaOfSpec<Spec>>;
export declare function deltaLake<S extends Schema = DynamicSchema>(conn: AnyConnection, options: LakeSourceOptions<undefined>): Promise<Frame<S>>;
export declare function deltaLake<Spec extends SchemaSpec>(conn: AnyConnection, options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function snapshotFromSource(
  conn: AnyConnection,
  source: SourceDescriptor,
  options: { readonly database?: string; readonly table: string; readonly pulledAt?: string; readonly signal?: AbortSignal },
): Promise<CatalogSnapshot>;

export interface PullTypesOptions {
  readonly docs?: boolean;
  readonly functions?: boolean;
  readonly observed?: boolean;
}

export interface EmitTypesOptions extends PullTypesOptions {
  readonly typeName?: string;
  readonly contracts?: string;
}

export interface ModuleOfOptions extends EmitTypesOptions {}

export interface FromDdlOptions {
  readonly database?: string;
  readonly pulledAt?: string;
  readonly serverVersion?: string;
  readonly annotations?: readonly RoleOverlay[];
  readonly semantics?: readonly TableSemanticsOverlay[];
}

export interface FromStandardSchemaOptions {
  readonly roles?: Roles;
  readonly io?: "input" | "output";
  readonly objectsAsJson?: boolean;
}

export declare function typesOf(snapshot: CatalogSnapshot, options?: EmitTypesOptions): string;
export declare function typesOf(snapshot: CatalogSnapshot, name: string, contracts: string, options?: PullTypesOptions): string;
export declare function typesDirOf(snapshot: CatalogSnapshot, options?: EmitTypesOptions): Readonly<Record<string, string>>;
export declare function typesDirOf(snapshot: CatalogSnapshot, name: string, contracts: string, options?: PullTypesOptions): Readonly<Record<string, string>>;
export declare function moduleOf(snapshot: CatalogSnapshot, options?: ModuleOfOptions): string;
export declare function fromDdl(ddlSql: string, options?: FromDdlOptions): CatalogSnapshot;
export declare function fromStandardSchema<S extends Schema = DynamicSchema>(
  database: string,
  name: string,
  schema: unknown,
  options?: FromStandardSchemaOptions,
): Frame<S>;

export interface BasinCatalogOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  readonly accountId: string;
  readonly bucket: string;
  readonly namespace: string;
  readonly table: string;
  readonly database?: string;
  readonly enableTableNamespaces?: boolean;
}

export interface BasinCatalogDDLOptions {
  readonly database: string;
  readonly accountId: string;
  readonly bucket: string;
  readonly namedCollection?: string;
  readonly token?: string;
  readonly warehouse?: string;
}

export declare function basinCatalogEndpoint(accountId: string, bucket: string): string;
export declare function basinCatalogDDL(options: BasinCatalogDDLOptions): string;
export declare function basin<S extends Schema = DynamicSchema>(options: BasinCatalogOptions<undefined>): Frame<S>;
export declare function basin<Spec extends SchemaSpec>(options: BasinCatalogOptions<Spec> & { readonly columns: Spec }): Frame<SchemaOfSpec<Spec>>;
export declare function basin<S extends Schema = DynamicSchema>(conn: AnyConnection, options: BasinCatalogOptions<undefined>): Promise<Frame<S>>;
export declare function basin<Spec extends SchemaSpec>(conn: AnyConnection, options: BasinCatalogOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export type IcebergRestAuth =
  | { readonly kind: "none" }
  | { readonly kind: "bearer"; readonly token: string }
  | {
      readonly kind: "oauth2";
      readonly clientId: string;
      readonly clientSecret: string;
      readonly tokenUrl?: string;
      readonly scope?: string;
    }
  | {
      readonly kind: "sigv4";
      readonly region: string;
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
      readonly service?: string;
    };

export interface PullIcebergRestOptions {
  readonly url: string;
  readonly warehouse?: string;
  readonly prefix?: string;
  readonly namespaces?: readonly string[];
  readonly database?: string;
  readonly auth?: IcebergRestAuth;
  readonly token?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly pulledAt?: string;
  readonly now?: Date;
}

export declare function pullIcebergRestCatalog(options: PullIcebergRestOptions): Promise<CatalogSnapshot>;
`,
  );

  // 12. `chdf/io`
  writeFileSync(
    resolve(DIST, "io.d.ts"),
    `import type {
  AnyTable,
  DelimitedHeaderSchema,
  DelimitedWriteOptions,
  DynamicSchema,
  InferredInlineSchema,
  JsonSchema,
  JsonSchemaInput,
  JsonSchemaObject,
  JsonSchemaOptions,
  JsonWriteOptions,
  QueryJsonSchema,
  Schema,
  SchemaOfSpec,
  SchemaSpec,
  SerializableRowsOptions,
  Table,
} from "./contracts.js";

export type {
  DelimitedWriteOptions,
  JsonSchema,
  JsonSchemaInput,
  JsonSchemaObject,
  JsonSchemaOptions,
  JsonWriteOptions,
  QueryJsonSchema,
  SerializableRowsOptions,
};

export interface DelimitedReadOptions<Spec extends SchemaSpec | undefined = undefined> {
  readonly delimiter?: string;
  readonly header?: boolean | readonly string[];
  readonly nullValues?: readonly string[];
  readonly columns?: Spec;
  readonly infer?: boolean;
  readonly trim?: boolean;
}

export interface RowsReadOptions<Spec extends SchemaSpec | undefined = undefined> {
  readonly columns?: Spec;
}

export interface FromArrowOptions<Spec extends SchemaSpec | undefined = undefined> {
  readonly columns?: Spec;
}

export declare function fromArrow<Spec extends SchemaSpec>(
  bytes: Uint8Array | ArrayBuffer,
  options: FromArrowOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromArrow<S extends Schema = DynamicSchema>(
  bytes: Uint8Array | ArrayBuffer,
  options?: FromArrowOptions<undefined>,
): Table<S>;

export declare function fromRows<Spec extends SchemaSpec>(
  rows: readonly object[],
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromRows<const Row extends object>(
  rows: readonly Row[],
  options?: RowsReadOptions<undefined>,
): Table<InferredInlineSchema<Row>>;
export declare function fromRows<S extends Schema = DynamicSchema>(
  rows: readonly object[],
  options?: RowsReadOptions<undefined>,
): Table<S>;

export declare function fromCsv<Spec extends SchemaSpec>(
  text: string,
  options: DelimitedReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromCsv<const Text extends string>(
  text: Text,
  options?: DelimitedReadOptions<undefined> & { readonly header?: true; readonly delimiter?: "," },
): Table<DelimitedHeaderSchema<Text, ",">>;
export declare function fromCsv<S extends Schema = DynamicSchema>(
  text: string,
  options?: DelimitedReadOptions<undefined>,
): Table<S>;

export declare function fromTsv<Spec extends SchemaSpec>(
  text: string,
  options: DelimitedReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromTsv<const Text extends string>(
  text: Text,
  options?: DelimitedReadOptions<undefined> & { readonly header?: true; readonly delimiter?: "\\t" },
): Table<DelimitedHeaderSchema<Text, "\\t">>;
export declare function fromTsv<S extends Schema = DynamicSchema>(
  text: string,
  options?: DelimitedReadOptions<undefined>,
): Table<S>;

export declare function fromJson<Spec extends SchemaSpec>(
  input: string | readonly object[],
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromJson<const Row extends object>(
  input: readonly Row[],
  options?: RowsReadOptions<undefined>,
): Table<InferredInlineSchema<Row>>;
export declare function fromJson<S extends Schema = DynamicSchema>(
  input: string | readonly object[],
  options?: RowsReadOptions<undefined>,
): Table<S>;

export declare function fromNdjson<Spec extends SchemaSpec>(
  text: string,
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromNdjson<S extends Schema = DynamicSchema>(
  text: string,
  options?: RowsReadOptions<undefined>,
): Table<S>;

export interface TableMarkdownOptions {
  readonly maxRows?: number;
}

export declare function toCsv(table: AnyTable, options?: DelimitedWriteOptions): string;
export declare function toTsv(table: AnyTable, options?: DelimitedWriteOptions): string;
export declare function toSerializableRows(table: AnyTable, options?: SerializableRowsOptions): Record<string, unknown>[];
export declare function toMarkdown(table: AnyTable, options?: TableMarkdownOptions): string;
export declare function toJson(table: AnyTable, options?: JsonWriteOptions): string;
export declare function toNdjson(table: AnyTable, options?: SerializableRowsOptions): string;

/** Derive deterministic, deeply frozen JSON Schemas for a query's parameters and result rows (L5, L10). */
export declare function toJsonSchema(input: JsonSchemaInput, options?: JsonSchemaOptions): QueryJsonSchema;
`,
  );

  // 13. \`chdf/mcp\`
  writeFileSync(
    resolve(DIST, "mcp.d.ts"),
    `import type {
  BindValue,
  Catalog,
  CatalogSnapshot,
  Connection,
  CorsOptions,
  CustomDocs,
  EndpointSpecInput,
  RequestPolicy,
  SealedCall,
  SealedClient,
  SealedEntry,
  SealManifest,
  SealManifestInput,
  SemanticModel,
  Table,
  VerifyManifestOptions,
} from "./contracts.js";
import type { AnalyticalReceipt, Ed25519PublicJwk, ReceiptAlgorithm, ReceiptLedger } from "./receipt.js";

export type JsonRpcId = string | number | null;

export declare const MCP_RECEIPTS_RESOURCE_URI = "chdf://receipts/chain";
export declare const MCP_APP_EXTENSION_ID = "io.modelcontextprotocol/ui";
export declare const MCP_APP_EXPLORER_URI = "ui://chdf/explorer";
export declare const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

export interface McpAppCspMeta {
  readonly connectDomains: readonly string[];
  readonly resourceDomains: readonly string[];
}

export declare const MCP_APP_CSP_META: McpAppCspMeta;

export interface McpAppMeasureMeta {
  readonly name: string;
  readonly kind: "additive" | "ratio" | "snapshot" | "nonAdditive" | "none";
  readonly numerator?: string;
  readonly denominator?: string;
  readonly scale?: number;
  readonly unit?: string;
}

export interface McpAppExplorerOptions {
  readonly title?: string;
  readonly resourceUri?: string;
  readonly allowedDrilldownTools?: readonly string[];
  readonly maxTableRows?: number;
  readonly theme?: "auto" | "light" | "dark";
  readonly initialPayload?: Readonly<Record<string, unknown>>;
}

export declare function buildMcpAppExplorerHtml(options?: McpAppExplorerOptions): string;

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
  readonly resource?: string;
  readonly authorizationServers: readonly string[];
  readonly scopesSupported?: readonly string[];
  readonly bearerMethodsSupported?: readonly ("header" | "body" | "query")[];
  readonly resourceDocumentation?: string;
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
  readonly serverParams?: Readonly<Record<string, BindValue>>;
  readonly tenantId?: string;
  readonly redact?: readonly string[] | McpRedactFn;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly allowSafePlans?: boolean;
  readonly allowFunctions?: readonly string[];
  readonly requireCausal?: boolean;
  readonly maxScanRows?: number | bigint;
  readonly maxScanBytes?: number | bigint;
  readonly maxRows?: number;
  readonly maxResultRows?: number;
  readonly redactColumns?: readonly string[];
  readonly prompts?: readonly McpPromptEntry[];
  readonly verifiedQueries?: readonly VerifiedQueryEntry[];
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  readonly now?: () => string;
  readonly enableMcpApps?: boolean;
  readonly receipts?: McpReceiptOptions;
  readonly table?: string;
  readonly extraDocs?: CustomDocs;
}

export interface McpReceiptOptions {
  readonly ledger?: ReceiptLedger;
  readonly genesisHash?: string;
  readonly algorithm?: ReceiptAlgorithm;
  readonly key?: string | Uint8Array;
  readonly privateKey?: CryptoKey;
  readonly publicKey?: CryptoKey | Ed25519PublicJwk | string | Uint8Array;
  readonly keyId?: string;
  readonly maxEntries?: number;
  readonly clock?: () => string;
  readonly onReceipt?: (receipt: AnalyticalReceipt) => void;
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
  readonly path?: string;
  readonly cors?: boolean | CorsOptions;
  readonly maxBodyBytes?: number;
  readonly oauth?: McpOAuthOptions;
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
  readonly softScanRows?: number | bigint;
  readonly softScanBytes?: number | bigint;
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

export declare function evaluateVerifiedQueries(
  entries: readonly VerifiedQueryEntry[],
  options?: {
    readonly catalog?: Catalog<any, any> | CatalogSnapshot;
    readonly conn?: Connection<any, any>;
    readonly model?: SemanticModel<any, any>;
    readonly models?: Readonly<Record<string, SemanticModel<any, any>>>;
    readonly policy?: RequestPolicy;
    readonly allowFunctions?: readonly string[];
    readonly requireCausal?: boolean;
    readonly maxNodes?: number;
    readonly maxDepth?: number;
  },
): readonly EvaluatedVerifiedQuery[];
export declare function createMcpServer(options?: McpServerOptions): McpServer;
export declare function serveMcpStdio(options?: McpStdioOptions): Promise<void>;
export declare function createMcpHandler(options?: McpHandlerOptions): (request: Request) => Promise<Response>;
export declare function toAiTools(
  target: SemanticModel<any, any> | SealManifestInput | readonly EndpointSpecInput[] | McpServerOptions,
  options?: AiToolsOptions,
): Readonly<Record<string, AiTool>>;
export declare function toLlmTools(
  target: SemanticModel<any, any> | SealManifestInput | readonly EndpointSpecInput[] | McpServerOptions,
  options?: LlmToolsOptions,
): readonly LlmToolDefinition[];
export declare function executeLlmToolCall(
  options: McpServerOptions,
  call: LlmToolCall,
): Promise<LlmToolCallExecutionResult>;
`,
  );

  // 14. \`chdf/ddl\`
  writeFileSync(
    resolve(DIST, "ddl.d.ts"),
    `import type {
  AnyFrame,
  BoundParam,
  CatalogSnapshot,
  Frame,
  InsertRowOf,
  MvSynthesisOptions,
  MvSynthesisResult,
  Roles,
  RowJs,
  SchemaOfSpec,
  SchemaSpec,
  ScopedRoles,
  StandardSchemaV1Props,
  TableDefaultsSpec,
  TableInfo,
  TJson,
  TypeSpec,
  ValidType,
  WireRowOf,
} from "./contracts.js";

export interface JsonTypeOptions {
  readonly shared?: Readonly<Record<string, TypeSpec<ValidType, boolean>>>;
  readonly maxDynamicPaths?: number;
  readonly maxDynamicTypes?: number;
}

export declare function json(options?: JsonTypeOptions): TypeSpec<TJson, false>;

export type TableEngineName =
  | "MergeTree"
  | "ReplacingMergeTree"
  | "SummingMergeTree"
  | "AggregatingMergeTree"
  | "CollapsingMergeTree"
  | "VersionedCollapsingMergeTree"
  | "Memory";

export type TableEngineSpec =
  | { readonly name: "MergeTree" }
  | { readonly name: "ReplacingMergeTree"; readonly version?: string; readonly isDeleted?: string }
  | { readonly name: "SummingMergeTree"; readonly columns?: readonly string[] }
  | { readonly name: "AggregatingMergeTree" }
  | { readonly name: "CollapsingMergeTree"; readonly sign: string }
  | { readonly name: "VersionedCollapsingMergeTree"; readonly sign: string; readonly version: string }
  | { readonly name: "Memory" };

export interface TableColumnDefault {
  readonly kind: "DEFAULT" | "MATERIALIZED" | "ALIAS";
  readonly expression: string;
}

export interface TableConstraintSpec {
  readonly name: string;
  readonly kind?: "check" | "assume";
  readonly expression: string;
}

export interface TableSkipIndexSpec {
  readonly name: string;
  readonly expression: string;
  readonly type: string;
  readonly granularity?: number;
}

export interface TableProjectionSpec {
  readonly name: string;
  readonly select?: string;
  readonly groupBy?: readonly string[];
  readonly orderBy: readonly string[];
}

export interface DefineTableSpec<
  S extends SchemaSpec = SchemaSpec,
  D = TableDefaultsSpec<S>,
> {
  readonly database: string;
  readonly name: string;
  readonly columns: S;
  readonly engine?: TableEngineName | TableEngineSpec;
  readonly orderBy?: string | readonly string[];
  readonly primaryKey?: string | readonly string[];
  readonly partitionBy?: string;
  readonly sampleBy?: string;
  readonly ttl?: string;
  readonly codecs?: Readonly<Partial<Record<keyof S & string, string>>>;
  readonly defaults?: D & TableDefaultsSpec<S>;
  readonly comments?: Readonly<Partial<Record<keyof S & string, string>>>;
  readonly constraints?: readonly TableConstraintSpec[];
  readonly indexes?: readonly TableSkipIndexSpec[];
  readonly projections?: readonly TableProjectionSpec[];
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  readonly tableComment?: string;
  readonly roles?: ScopedRoles<keyof S & string>;
}

export interface NormalizedTableDef {
  readonly database: string;
  readonly name: string;
  readonly columns: readonly {
    readonly name: string;
    readonly typeText: string;
    readonly codec?: string;
    readonly default?: TableColumnDefault;
    readonly comment?: string;
  }[];
  readonly engine: TableEngineSpec;
  readonly orderBy: readonly string[];
  readonly primaryKey: readonly string[];
  readonly partitionBy?: string;
  readonly sampleBy?: string;
  readonly ttl?: string;
  readonly constraints: readonly { readonly name: string; readonly kind: "check" | "assume"; readonly expression: string }[];
  readonly indexes: readonly TableSkipIndexSpec[];
  readonly projections: readonly TableProjectionSpec[];
  readonly settings: Readonly<Record<string, string | number | boolean>>;
  readonly tableComment?: string;
  readonly roles?: Roles;
}

export interface ToDdlOptions {
  readonly ifNotExists?: boolean;
  readonly onCluster?: string;
}

export interface DefinedTable<
  S extends SchemaSpec = SchemaSpec,
  D = {},
> extends Frame<SchemaOfSpec<S>> {
  readonly database: string;
  readonly table: string;
  readonly columns: S;
  readonly tableDef: NormalizedTableDef;
  readonly $inferRow: RowJs<SchemaOfSpec<S>>;
  readonly $inferInsert: InsertRowOf<SchemaOfSpec<S>, D>;
  readonly $inferWire: WireRowOf<SchemaOfSpec<S>>;
  readonly "~standard": StandardSchemaV1Props<
    InsertRowOf<SchemaOfSpec<S>, D>,
    RowJs<SchemaOfSpec<S>>
  >;
  toDDL(options?: ToDdlOptions): string;
  toTableInfo(): TableInfo;
}

export interface SnapshotFromTablesOptions {
  readonly pulledAt?: string;
  readonly serverVersion?: string;
}

export interface SnapshotToDdlOptions {
  readonly localEngines?: boolean;
  readonly ifNotExists?: boolean;
  readonly databases?: readonly string[];
  readonly targetDatabase?: string;
  readonly onCluster?: string;
  readonly fallbackEngine?: TableEngineName;
}

export interface SnapshotDdlPlan {
  readonly statements: readonly string[];
  readonly sql: string;
  readonly databases: readonly string[];
  readonly tables: readonly string[];
  readonly dictionaries: readonly string[];
  readonly skipped: readonly { readonly name: string; readonly reason: string }[];
}

export type MigrationOperationKind =
  | "create_database"
  | "create_table"
  | "add_column"
  | "modify_column"
  | "add_constraint"
  | "add_index"
  | "add_projection"
  | "drop_constraint"
  | "drop_index"
  | "drop_projection"
  | "modify_column_narrowing"
  | "drop_column"
  | "drop_table";

export interface MigrationStatement {
  readonly kind: MigrationOperationKind;
  readonly target: string;
  readonly sql: string;
  readonly destructive: boolean;
}

export type MigrationAdvisoryKind =
  | "drop_table"
  | "drop_column"
  | "drop_index"
  | "drop_projection"
  | "drop_constraint"
  | "narrowing_column"
  | "engine_change"
  | "sorting_key_change"
  | "primary_key_change"
  | "partition_key_change"
  | "sampling_key_change"
  | "dictionary_change"
  | "view_change";

export interface MigrationAdvisory {
  readonly kind: MigrationAdvisoryKind;
  readonly target: string;
  readonly reason: string;
  readonly sql?: string;
}

export interface PlanMigrationOptions {
  readonly allowDestructive?: boolean;
  readonly ifNotExists?: boolean;
  readonly localEngines?: boolean;
  readonly onCluster?: string;
  readonly databases?: readonly string[];
}

export interface MigrationPlan {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly statements: readonly string[];
  readonly operations: readonly MigrationStatement[];
  readonly blocked: readonly MigrationAdvisory[];
  readonly advisories: readonly MigrationAdvisory[];
  readonly sql: string;
  readonly hasChanges: boolean;
  readonly hasDestructive: boolean;
  readonly diff: unknown;
}

export interface DdlExecutable {
  exec?(statement: string): Promise<unknown> | unknown;
  queryAsync?(sql: string, opts?: { readonly format?: string }): Promise<unknown>;
  query?(sql: string, format?: string): unknown;
  execute?(request: unknown): Promise<{ readonly batches: AsyncIterable<Uint8Array> }>;
}

export interface SeedCatalogOptions extends SnapshotToDdlOptions {
  readonly dryRun?: boolean;
}

export interface SeedCatalogResult {
  readonly statements: readonly string[];
  readonly executed: number;
  readonly databases: readonly string[];
  readonly tables: readonly string[];
  readonly dictionaries: readonly string[];
  readonly skipped: readonly { readonly name: string; readonly reason: string }[];
}

export type MigrationInput = CatalogSnapshot | readonly DefinedTable<any, any>[];

export declare function mapToLocalEngine(engine: string): string;
export declare function defineTable<
  const S extends SchemaSpec,
  const D = {},
>(spec: DefineTableSpec<S, D>): DefinedTable<S, D>;
export declare function snapshotFromTables(
  tables: readonly DefinedTable<any, any>[],
  options?: SnapshotFromTablesOptions,
): CatalogSnapshot;
export declare function snapshotToDdl(snapshot: CatalogSnapshot, options?: SnapshotToDdlOptions): SnapshotDdlPlan;
export declare function planMigration(
  prevInput: MigrationInput,
  nextInput: MigrationInput,
  options?: PlanMigrationOptions,
): MigrationPlan;
export declare function executeDdlStatements(conn: unknown, statements: readonly string[]): Promise<number>;
export declare function seedCatalog(
  conn: unknown,
  snapshot: CatalogSnapshot,
  options?: SeedCatalogOptions,
): Promise<SeedCatalogResult>;

export type MvLatencyGuardSpec =
  | MvSynthesisResult
  | {
      readonly viewSelectSql: string;
      readonly targetTable?: string;
      readonly settings?: Readonly<Record<string, string | number | boolean>>;
    };

export type MvLatencyGuardSample =
  | readonly Readonly<Record<string, unknown>>[]
  | { readonly sql: string; readonly params?: readonly BoundParam[] }
  | string;

export interface MvLatencyGuardLimits {
  readonly maxRows?: number;
  readonly maxElapsedMs?: number;
  readonly maxThreads?: number;
  readonly throwOnViolation?: boolean;
  readonly signal?: AbortSignal;
}

export interface MvLatencyGuardResult {
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly rowsEvaluated: number;
  readonly maxRows: number;
  readonly maxElapsedMs: number;
  readonly maxThreads: number;
  readonly violations: readonly string[];
}

export interface MvVdeOptions extends Omit<MvSynthesisOptions, "tableName" | "viewName"> {
  readonly name: string;
  readonly alias?: string;
  readonly previousHash?: string;
  readonly retireHashes?: readonly string[];
}

export interface MvVdePlan {
  readonly name: string;
  readonly alias: string;
  readonly database: string;
  readonly hash: string;
  readonly hash8: string;
  readonly versionedTable: string;
  readonly versionedView: string;
  readonly fqVersionedTable: string;
  readonly fqVersionedView: string;
  readonly fqAliasView: string;
  readonly tableDdl: string;
  readonly viewDdl: string;
  readonly promoteSql: string;
  readonly rollbackSql: string | undefined;
  readonly cleanupSql: readonly string[];
  readonly statements: readonly string[];
  readonly mv: MvSynthesisResult;
}

export declare function checkMvLatencyGuard(
  conn: unknown,
  mvSpec: MvLatencyGuardSpec,
  sampleRows: MvLatencyGuardSample,
  limits?: MvLatencyGuardLimits,
): Promise<MvLatencyGuardResult>;
export declare const planMvVde: (mvFrame: AnyFrame, options: MvVdeOptions) => MvVdePlan;
`,
  );

  // 15. `chdf/react`
  writeFileSync(
    resolve(DIST, "react.d.ts"),
    `import type {
  AnalyticalRequest,
  BindValue,
  ExecOptions,
  ModelDescription,
  RequestPolicy,
  SealedClient,
  SealedInfiniteQueryConfig,
  SealedInfiniteQueryOptions,
  SealedOptionalAliases,
  SealedQueriesMap,
  SealedQueryKey,
  SealedQueryOptions,
  SealedQueryOptionsExtras,
  SealedQueryRunner,
  SealedResource,
  SealedResourceStatus,
  SealedTypedInfiniteQueryConfig,
  Table,
} from "./contracts.js";

export type {
  SealedInfiniteQueryConfig,
  SealedInfiniteQueryOptions,
  SealedQueryKey,
  SealedQueryOptions,
  SealedQueryOptionsExtras,
  SealedQueryRunner,
  SealedResource,
  SealedResourceStatus,
  SealedTypedInfiniteQueryConfig,
};

export declare const sealedQueryKey: <
  TParams extends Readonly<Record<string, BindValue>> = Readonly<Record<string, BindValue>>,
>(
  id: string,
  params?: TParams,
) => SealedQueryKey;

export declare const sealedQueryOptions: {
  <M extends SealedQueriesMap, K extends SealedOptionalAliases<M>>(
    client: SealedClient<M>,
    id: K,
    params?: M[K]["params"],
    opts?: SealedQueryOptionsExtras<Table<M[K]["row"]>>,
  ): SealedQueryOptions<Table<M[K]["row"]>>;
  <M extends SealedQueriesMap, K extends keyof M & string>(
    client: SealedClient<M>,
    id: K,
    params: M[K]["params"],
    opts?: SealedQueryOptionsExtras<Table<M[K]["row"]>>,
  ): SealedQueryOptions<Table<M[K]["row"]>>;
  <TTable extends Table = Table>(
    client: SealedQueryRunner & { readonly manifest?: never },
    id: string,
    params?: Readonly<Record<string, BindValue>>,
    opts?: SealedQueryOptionsExtras<TTable>,
  ): SealedQueryOptions<TTable>;
};

export declare const sealedInfiniteQueryOptions: {
  <M extends SealedQueriesMap, K extends keyof M & string>(
    client: SealedClient<M>,
    id: K,
    config: SealedTypedInfiniteQueryConfig<M[K]["params"], M[K]["row"]>,
    opts?: SealedQueryOptionsExtras<Table<M[K]["row"]>>,
  ): SealedInfiniteQueryOptions<Table<M[K]["row"]>>;
  <TTable extends Table = Table>(
    client: SealedQueryRunner & { readonly manifest?: never },
    id: string,
    config: SealedInfiniteQueryConfig,
    opts?: SealedQueryOptionsExtras<TTable>,
  ): SealedInfiniteQueryOptions<TTable>;
};

export declare const createSealedResource: {
  <M extends SealedQueriesMap, K extends SealedOptionalAliases<M>>(
    client: SealedClient<M>,
    id: K,
    params?: M[K]["params"],
    opts?: { readonly execOptions?: ExecOptions },
  ): SealedResource<Table<M[K]["row"]>>;
  <M extends SealedQueriesMap, K extends keyof M & string>(
    client: SealedClient<M>,
    id: K,
    params: M[K]["params"],
    opts?: { readonly execOptions?: ExecOptions },
  ): SealedResource<Table<M[K]["row"]>>;
  <TTable extends Table = Table>(
    client: SealedQueryRunner & { readonly manifest?: never },
    id: string,
    params?: Readonly<Record<string, BindValue>>,
    opts?: { readonly execOptions?: ExecOptions },
  ): SealedResource<TTable>;
};

export interface TanStackDbSyncParams<TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> {
  readonly begin: () => void;
  readonly write: (message: { readonly type: "insert" | "update" | "delete"; readonly value: TRow }) => void;
  readonly commit: () => void;
  readonly markReady: () => void;
  readonly truncate?: () => void;
}

export interface TanStackDbSchemaMeta {
  readonly source: "sealed" | "semantic";
  readonly name: string;
  readonly primaryKey?: readonly string[];
  readonly columns: readonly {
    readonly name: string;
    readonly type?: string;
    readonly nullable?: boolean;
  }[];
  readonly measures?: readonly {
    readonly name: string;
    readonly kind?: string;
    readonly roleKind?: string;
  }[];
}

export interface TanStackDbCursorConfig<TTable extends Table = Table> {
  readonly cursorKeys: readonly string[];
  readonly initialPageParam: string | null;
  readonly getNextPageParam: (lastPage: TTable) => string | null;
}

export interface TanStackDbCollectionOptions<
  TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
  TTable extends Table = Table,
> {
  readonly id: string;
  readonly queryKey: readonly unknown[];
  readonly getKey: (item: TRow) => string | number;
  readonly queryFn: (ctx?: { readonly signal?: AbortSignal }) => Promise<readonly TRow[]>;
  readonly sync: (params: TanStackDbSyncParams<TRow>) => () => void;
  readonly cursor?: TanStackDbCursorConfig<TTable>;
  readonly schema: TanStackDbSchemaMeta;
  readonly [extra: string]: unknown;
}

export interface SealedCollectionConfig<TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> {
  readonly id?: string;
  readonly getKey?: ((item: TRow) => string | number) | string | readonly string[];
  readonly params?: Readonly<Record<string, BindValue>>;
  readonly cursorKeys?: readonly string[];
  readonly mapCursorParams?: (cursor: string | null) => Readonly<Record<string, BindValue>> | undefined;
  readonly initialPageParam?: string | null;
  readonly maxPages?: number;
  readonly execOptions?: ExecOptions;
}

export interface SemanticCollectionSource {
  describe?(): ModelDescription;
  request?(req: AnalyticalRequest, policy?: RequestPolicy): { collect(options?: ExecOptions): Promise<Table> };
  execute?(req: AnalyticalRequest, policy?: RequestPolicy, options?: ExecOptions): Promise<Table>;
}

export interface SemanticCollectionConfig<TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> {
  readonly id?: string;
  readonly request: AnalyticalRequest;
  readonly policy?: RequestPolicy;
  readonly getKey?: ((item: TRow) => string | number) | string | readonly string[];
  readonly cursorKeys?: readonly string[];
  readonly maxPages?: number;
  readonly execOptions?: ExecOptions;
}

export declare const sealedCollectionOptions: <TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(
  client: SealedQueryRunner,
  id: string,
  config?: SealedCollectionConfig<TRow>,
  opts?: Readonly<Record<string, unknown>>,
) => TanStackDbCollectionOptions<TRow>;

export declare const semanticCollectionOptions: <TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(
  source: SemanticCollectionSource,
  config: SemanticCollectionConfig<TRow>,
  opts?: Readonly<Record<string, unknown>>,
) => TanStackDbCollectionOptions<TRow>;
`,
  );

  // 16. `chdf/parquet` (self-contained .d.ts with zero devDependency type imports)
  writeFileSync(
    resolve(DIST, "parquet.d.ts"),
    `import type {
  ChDtype,
  DynamicSchema,
  LocalFrame,
  LocalFrameOptions,
  Table,
} from "./contracts.js";

export interface AsyncBuffer {
  readonly byteLength: number;
  slice(start: number, end?: number): ArrayBuffer | Promise<ArrayBuffer>;
}

export type ParquetSource = Uint8Array | ArrayBuffer | ArrayBufferView | string | AsyncBuffer;

export type ParquetWriteCodec = "UNCOMPRESSED" | "SNAPPY";

export interface ParquetFetchOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly initialFetchSize?: number;
}

export interface ParquetReadOptions extends ParquetFetchOptions {
  readonly columns?: readonly string[];
  readonly rowStart?: number;
  readonly rowEnd?: number;
  readonly metadata?: ParquetFileMetadata;
}

export interface ParquetColumnMeta {
  readonly name: string;
  readonly typeText: string;
  readonly dtype: ChDtype;
  readonly nullable: boolean;
  readonly physicalType: string;
  readonly logicalType?: string;
  readonly convertedType?: string;
  readonly codec?: string;
}

export interface ParquetRowGroupMeta {
  readonly numRows: number;
  readonly totalByteSize: number;
  readonly codecs: readonly string[];
}

export interface ParquetFileMetadata {
  readonly version: number;
  readonly numRows: number;
  readonly numRowsBigInt: bigint;
  readonly numRowGroups: number;
  readonly createdBy?: string;
  readonly keyValueMetadata?: Readonly<Record<string, string>>;
  readonly columns: readonly ParquetColumnMeta[];
  readonly rowGroups: readonly ParquetRowGroupMeta[];
  readonly raw: unknown;
}

export interface ParquetWriteOptions {
  readonly codec?: ParquetWriteCodec;
  readonly rowGroupSize?: number;
  readonly pageSize?: number;
  readonly kvMetadata?: Readonly<Record<string, string>>;
  readonly createdBy?: string;
}

export declare const PARQUET_COMPRESSORS: Readonly<Record<string, (input: Uint8Array, outputLength: number) => Uint8Array>>;
export declare function decompressGzipAsync(bytes: Uint8Array): Promise<Uint8Array>;
export declare function readParquetMetadata(source: ParquetSource, options?: ParquetFetchOptions): Promise<ParquetFileMetadata>;
export declare function readParquet(source: ParquetSource, options?: ParquetReadOptions): Promise<Table<DynamicSchema>>;
export declare function parquetToLocal(source: ParquetSource, options?: ParquetReadOptions & { readonly local?: LocalFrameOptions }): Promise<LocalFrame<DynamicSchema>>;
export declare function writeParquet(input: Table | readonly Record<string, unknown>[], options?: ParquetWriteOptions): Uint8Array;
`,
  );

  // 17. `chdf/mosaic` (self-contained .d.ts with zero external dependencies)
  writeFileSync(
    resolve(DIST, "mosaic.d.ts"),
    `import type {
  AnalyticalRequest,
  BindValue,
  CatalogSnapshot,
  Connection,
  Frame,
  LocalFrame,
  Measure,
  RequestPolicy,
  SealedClient,
  SemanticModel,
  Table,
  ValidatedAnalyticalRequest,
  WhereExpr,
} from "./contracts.js";

export interface MosaicArrowTableLike {
  readonly numRows: number;
  readonly numCols: number;
  readonly columns: readonly { readonly name: string; readonly typeText: string }[];
  getChild?(name: string): unknown;
  toArray(): readonly Readonly<Record<string, unknown>>[];
  toIPC?(): Uint8Array;
}

export type MosaicAggOp = "sum" | "mean" | "avg" | "min" | "max" | "count" | "first" | "last" | "ratio";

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

export interface MosaicConnector {
  query(query: MosaicQuery): Promise<unknown>;
}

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
  readonly table?: string;
  readonly queryId?: string;
  readonly params?: Readonly<Record<string, BindValue>>;
  readonly dimensions?: readonly (string | HybridPreaggBinSpec)[];
  readonly measures?: readonly HybridPreaggMeasureSpec[] | Readonly<Record<string, HybridMeasureKind | Omit<HybridPreaggMeasureSpec, "name"> | Measure>>;
  readonly timeColumn?: string;
  readonly where?: readonly WhereExpr[];
  readonly maxCubeRows?: number;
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

export declare const createHybridPreaggConnector: (
  source: HybridPreaggSource,
  options?: HybridPreaggOptions,
) => HybridPreaggConnector;

export declare const requestToSearchParams: (req: AnalyticalRequest) => URLSearchParams;

export declare const searchParamsToRequest: {
  (params: URLSearchParams | string | Readonly<Record<string, string | readonly string[]>>, model: SemanticModel<any, any>, policy?: RequestPolicy): ValidatedAnalyticalRequest;
  (params: URLSearchParams | string | Readonly<Record<string, string | readonly string[]>>, model?: undefined, policy?: RequestPolicy): AnalyticalRequest;
};

export declare const createExploreHandler: (
  source: ExploreSource,
  options?: ExploreHandlerOptions,
) => (req: Request) => Promise<Response>;
`,
  );
  // 17. `chdf/ossie` and `chdf/contracts` (auto-generated from src/*.ts with JSDoc preserved)
  const tmpSubDts = mkdtempSync(join(tmpdir(), "chdf-subpath-dts-"));
  try {
    const tscBin = resolve(ROOT, "node_modules/typescript/bin/tsc");
    execFileSync(
      process.execPath,
      [
        tscBin,
        "--ignoreConfig",
        "--declaration",
        "--emitDeclarationOnly",
        "--target",
        "es2023",
        "--module",
        "nodenext",
        "--moduleResolution",
        "nodenext",
        "--strict",
        "--skipLibCheck",
        "--allowImportingTsExtensions",
        "--outDir",
        tmpSubDts,
        resolve(ROOT, "src/ossie.ts"),
        resolve(ROOT, "src/contracts-odcs.ts"),
        resolve(ROOT, "src/audience.ts"),
        resolve(ROOT, "src/lake.ts"),
        resolve(ROOT, "src/receipt.ts"),
      ],
      { cwd: ROOT, encoding: "utf8", stdio: "pipe" },
    );
    for (const modName of ["ossie", "contracts-odcs", "audience", "lake", "receipt"] as const) {
      const raw = readFileSync(join(tmpSubDts, `src/${modName}.d.ts`), "utf8");
      const rewritten = raw
        .replace(/(from\s+["'])\.\.\/spec\/contracts\.(?:ts|js)(["'])/g, "$1./contracts.js$2")
        .trim();
      const finalDts = /(?:^|\n)export\s*\{\s*\};\s*$/.test(rewritten) ? `${rewritten}\n` : `${rewritten}\nexport {};\n`;
      for (const m of finalDts.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
        if (m[1] !== "./contracts.js") {
          throw new Error(`Unexpected import ${JSON.stringify(m[1])} in emitted dist/${modName}.d.ts`);
        }
      }
      writeFileSync(resolve(DIST, `${modName}.d.ts`), finalDts, "utf8");
    }
  } finally {
    rmSync(tmpSubDts, { recursive: true, force: true });
  }
}

const SEALED_FORBIDDEN_COMPILER = [
  "src/sql.ts",
  "src/bind.ts",
  "src/frame.ts",
  "src/expr.ts",
  "src/formula.ts",
  "src/load.ts",
  "src/catalog.ts",
  "src/source.ts",
  "src/model.ts",
  "src/local.ts",
  "src/io.ts",
] as const;

export async function buildDist(): Promise<{
  readonly files: readonly string[];
  readonly sealedCompilerFree: boolean;
  readonly sealedArrowFree: boolean;
}> {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });

  // 1. Shared ESM build (\`splitting: true\` shares singletons like Fr, ChdfError & codec registry
  //    across every subpath AND \`dist/cli.js\`, #414).
  const shared = await build({
    entryPoints: {
      index: resolve(ROOT, "src/index.ts"),
      guide: resolve(ROOT, "src/guide.ts"),
      "guide/packs": resolve(ROOT, "src/guide-packs.ts"),
      arrow: resolve(ROOT, "src/arrow.ts"),
      sealed: resolve(ROOT, "src/sealed.ts"),
      seal: resolve(ROOT, "src/seal.ts"),
      "packs/qf": resolve(ROOT, "src/packs/qf.ts"),
      "packs/otel": resolve(ROOT, "src/packs/otel.ts"),
      "packs/macro": resolve(ROOT, "src/packs/macro.ts"),
      "packs/futures": resolve(ROOT, "src/packs/futures.ts"),
      "packs/analytics": resolve(ROOT, "src/packs/analytics.ts"),
      "packs/genai": resolve(ROOT, "src/packs/genai.ts"),
      "packs/ops": resolve(ROOT, "src/packs/ops.ts"),
      chdb: resolve(ROOT, "src/chdb.ts"),
      sources: resolve(ROOT, "src/sources.ts"),
      io: resolve(ROOT, "src/io.ts"),
      mcp: resolve(ROOT, "src/mcp.ts"),
      ddl: resolve(ROOT, "src/ddl.ts"),
      react: resolve(ROOT, "src/react.ts"),
      parquet: resolve(ROOT, "src/parquet.ts"),
      mosaic: resolve(ROOT, "src/mosaic.ts"),
      ossie: resolve(ROOT, "src/ossie.ts"),
      "contracts-odcs": resolve(ROOT, "src/contracts-odcs.ts"),
      audience: resolve(ROOT, "src/audience.ts"),
      lake: resolve(ROOT, "src/lake.ts"),
      receipt: resolve(ROOT, "src/receipt.ts"),
      cli: resolve(ROOT, "src/cli.ts"),
    },
    outdir: DIST,
    chunkNames: "chunks/[name]-[hash]",
    bundle: true,
    splitting: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: ["node:*", "chdb"],
    plugins: [
      preserveArrowSideEffectPlugin,
      guideTypesTrimPlugin,
      wkGeoJsonStubPlugin,
      {
        name: "hyparquet-browser-entry",
        setup(b) {
          b.onResolve({ filter: /^hyparquet$/ }, () => ({
            path: resolve(ROOT, "node_modules/hyparquet/src/index.js"),
          }));
          b.onResolve({ filter: /^hyparquet-writer$/ }, () => ({
            path: resolve(ROOT, "node_modules/hyparquet-writer/src/index.js"),
          }));
        },
      },
      {
        name: "hyparquet-compressors-alias",
        setup(b) {
          const compressPath = resolve(ROOT, "src/compress.ts");
          const errorsPath = resolve(ROOT, "src/errors.ts");
          b.onResolve({ filter: /^hyparquet-compressors$/ }, () => ({
            path: "pure-ts",
            namespace: "chdf-edge-codecs",
          }));
          b.onLoad({ filter: /.*/, namespace: "chdf-edge-codecs" }, () => ({
            resolveDir: resolve(ROOT, "src"),
            loader: "js",
            contents: [
              `import { decodeLz4Block, decodeLz4Hadoop, decodeZstd, gunzipSync, inflateAvroDeflate } from ${JSON.stringify(compressPath)};`,
              `import { fail } from ${JSON.stringify(errorsPath)};`,
              `export const decompressZstd = (input, outputLength) => decodeZstd(input, outputLength);`,
              `export const decompressLz4 = (input, outputLength) => decodeLz4Hadoop(input, outputLength);`,
              `export const decompressLz4Raw = (input, outputLength) => decodeLz4Block(input, outputLength);`,
              `export const decompressGzip = (input, outputLength) => gunzipSync(input, outputLength !== undefined ? { maxOutputBytes: outputLength } : undefined);`,
              `export const decompressBrotli = () => fail("E-CAPABILITY", "BROTLI decompression is unavailable in the pure-JS edge bundle; escalate to ClickHouse via adaptiveExecute().");`,
              `export const decompressSnappy = () => fail("E-CAPABILITY", "Use hyparquet built-in pure-JS SNAPPY instead of Wasm hysnappy.");`,
              `export const gunzip = (input) => inflateAvroDeflate(input);`,
              `export const compressors = Object.freeze({ ZSTD: decompressZstd, LZ4_RAW: decompressLz4Raw, LZ4: decompressLz4, GZIP: decompressGzip, BROTLI: decompressBrotli });`,
            ].join("\n"),
          }));
        },
      },
    ],
    sourcemap: true,
    metafile: true,
    logLevel: "warning",
  });
  chmodSync(resolve(DIST, "cli.js"), 0o755);

  // 2. TypeScript Language Service Plugin (`@chdf/chdf/ts-plugin`, both ESM and CJS for tsserver).
  await build({
    entryPoints: [resolve(ROOT, "src/ts-plugin.ts")],
    outfile: resolve(DIST, "ts-plugin.js"),
    bundle: true,
    format: "esm",
    target: "node22",
    platform: "node",
    external: ["node:*", "typescript"],
    sourcemap: true,
    logLevel: "warning",
  });
  await build({
    entryPoints: [resolve(ROOT, "src/ts-plugin.ts")],
    outfile: resolve(DIST, "ts-plugin.cjs"),
    bundle: true,
    format: "cjs",
    target: "node22",
    platform: "node",
    external: ["node:*", "typescript"],
    footer: { js: "module.exports = Object.assign(module.exports.default, module.exports);" },
    sourcemap: true,
    logLevel: "warning",
  });

  // 3. Declarations (`dist/*.d.ts`).
  emitDeclarations();

  // Verify `dist/sealed.js` and its transitive chunk imports contain zero compiler modules,
  // zero Arrow/Flechette modules, and zero `node:*` built-ins; and `dist/index.js` contains zero `node:*` built-ins.
  const outputs = shared.metafile.outputs;
  const walkGraph = (entry: string): { readonly inputs: Set<string>; readonly externals: Set<string> } => {
    const visited = new Set<string>();
    const inputs = new Set<string>();
    const externals = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const meta = outputs[cur];
      if (!meta) continue;
      for (const inp of Object.keys(meta.inputs)) inputs.add(inp);
      for (const imp of meta.imports) {
        if (imp.kind === "import-statement") {
          if (imp.external) externals.add(imp.path);
          else queue.push(imp.path);
        }
      }
    }
    return { inputs, externals };
  };

  const sealedGraph = walkGraph("dist/sealed.js");
  const badCompiler = [...sealedGraph.inputs].filter((inp) => SEALED_FORBIDDEN_COMPILER.some((mod) => inp.endsWith(mod)));
  const badArrow = [
    ...[...sealedGraph.inputs].filter((inp) => inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)),
    ...[...sealedGraph.externals].filter((p) => p === "./arrow.js" || /arrow|flechette/i.test(p)),
  ];
  const badSealedNode = [...sealedGraph.externals].filter((p) => p.startsWith("node:"));
  const sealedCompilerFree = badCompiler.length === 0;
  const sealedArrowFree = badArrow.length === 0;
  if (!sealedCompilerFree) {
    throw new Error(`dist/sealed.js pulled in compiler modules: ${badCompiler.join(", ")}`);
  }
  if (!sealedArrowFree) {
    throw new Error(`dist/sealed.js pulled in Arrow/Flechette modules: ${badArrow.join(", ")}`);
  }
  if (badSealedNode.length > 0) {
    throw new Error(`dist/sealed.js pulled in Node built-ins: ${badSealedNode.join(", ")}`);
  }

  const indexGraph = walkGraph("dist/index.js");
  const badIndexNode = [...indexGraph.externals].filter((p) => p.startsWith("node:"));
  if (badIndexNode.length > 0) {
    throw new Error(`dist/index.js pulled in Node built-ins: ${badIndexNode.join(", ")}`);
  }

  const sealGraph = walkGraph("dist/seal.js");
  const badSealNode = [...sealGraph.externals].filter((p) => p.startsWith("node:"));
  if (badSealNode.length > 0) {
    throw new Error(`dist/seal.js pulled in Node built-ins: ${badSealNode.join(", ")}`);
  }

  const mcpGraph = walkGraph("dist/mcp.js");
  const badMcpNode = [...mcpGraph.externals].filter((p) => p.startsWith("node:"));
  const badMcpArrow = [
    ...[...mcpGraph.inputs].filter((inp) => inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)),
    ...[...mcpGraph.externals].filter((p) => p === "./arrow.js" || /arrow|flechette/i.test(p)),
  ];
  if (badMcpNode.length > 0) {
    throw new Error(`dist/mcp.js pulled in Node built-ins: ${badMcpNode.join(", ")}`);
  }
  if (badMcpArrow.length > 0) {
    throw new Error(`dist/mcp.js pulled in Arrow/Flechette modules: ${badMcpArrow.join(", ")}`);
  }

  const ddlGraph = walkGraph("dist/ddl.js");
  const badDdlNode = [...ddlGraph.externals].filter((p) => p.startsWith("node:"));
  const badDdlArrow = [
    ...[...ddlGraph.inputs].filter((inp) => inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)),
    ...[...ddlGraph.externals].filter((p) => p === "./arrow.js" || /arrow|flechette/i.test(p)),
  ];
  if (badDdlNode.length > 0) {
    throw new Error(`dist/ddl.js pulled in Node built-ins: ${badDdlNode.join(", ")}`);
  }
  if (badDdlArrow.length > 0) {
    throw new Error(`dist/ddl.js pulled in Arrow/Flechette modules: ${badDdlArrow.join(", ")}`);
  }

  const reactGraph = walkGraph("dist/react.js");
  const badReactNode = [...reactGraph.externals].filter((p) => p.startsWith("node:"));
  const badReactDep = [
    ...[...reactGraph.externals].filter((p) => /^react($|\/)/.test(p)),
    ...[...reactGraph.inputs].filter((inp) => /node_modules\/react/.test(inp)),
  ];
  const badReactArrow = [
    ...[...reactGraph.inputs].filter((inp) => inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)),
    ...[...reactGraph.externals].filter((p) => p === "./arrow.js" || /arrow|flechette/i.test(p)),
  ];
  if (badReactNode.length > 0) {
    throw new Error(`dist/react.js pulled in Node built-ins: ${badReactNode.join(", ")}`);
  }
  if (badReactDep.length > 0) {
    throw new Error(`dist/react.js pulled in React runtime: ${badReactDep.join(", ")}`);
  }
  if (badReactArrow.length > 0) {
    throw new Error(`dist/react.js pulled in Arrow/Flechette modules: ${badReactArrow.join(", ")}`);
  }

  const parquetGraph = walkGraph("dist/parquet.js");
  const badParquetNode = [...parquetGraph.externals].filter((p) => p.startsWith("node:") || p === "fs");
  const badParquetCompressors = [...parquetGraph.inputs].filter((inp) => /hyparquet-compressors/i.test(inp));
  const badParquetArrow = [
    ...[...parquetGraph.inputs].filter((inp) => inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)),
    ...[...parquetGraph.externals].filter((p) => p === "./arrow.js" || /arrow|flechette/i.test(p)),
  ];
  if (badParquetNode.length > 0) {
    throw new Error(`dist/parquet.js pulled in Node built-ins: ${badParquetNode.join(", ")}`);
  }
  if (badParquetCompressors.length > 0) {
    throw new Error(`dist/parquet.js pulled in hyparquet-compressors: ${badParquetCompressors.join(", ")}`);
  }
  if (badParquetArrow.length > 0) {
    throw new Error(`dist/parquet.js pulled in Arrow/Flechette modules: ${badParquetArrow.join(", ")}`);
  }

  const mosaicGraph = walkGraph("dist/mosaic.js");
  const badMosaicNode = [...mosaicGraph.externals].filter((p) => p.startsWith("node:"));
  const badMosaicArrow = [
    ...[...mosaicGraph.inputs].filter((inp) => inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)),
    ...[...mosaicGraph.externals].filter((p) => p === "./arrow.js" || /arrow|flechette/i.test(p)),
  ];
  if (badMosaicNode.length > 0) {
    throw new Error(`dist/mosaic.js pulled in Node built-ins: ${badMosaicNode.join(", ")}`);
  }
  if (badMosaicArrow.length > 0) {
    throw new Error(`dist/mosaic.js pulled in Arrow/Flechette modules: ${badMosaicArrow.join(", ")}`);
  }
  for (const rel of ["dist/ossie.js", "dist/contracts-odcs.js", "dist/audience.js"] as const) {
    const g = walkGraph(rel);
    const badNode = [...g.externals].filter((p) => p.startsWith("node:") || p === "fs");
    const badArrow = [
      ...[...g.inputs].filter((inp) => inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)),
      ...[...g.externals].filter((p) => p === "./arrow.js" || /arrow|flechette/i.test(p)),
    ];
    const badPq = [...g.inputs].filter((inp) => /hyparquet/i.test(inp));
    if (badNode.length > 0) throw new Error(`${rel} pulled in Node built-ins: ${badNode.join(", ")}`);
    if (badArrow.length > 0) throw new Error(`${rel} pulled in Arrow/Flechette modules: ${badArrow.join(", ")}`);
    if (badPq.length > 0) throw new Error(`${rel} pulled in hyparquet modules: ${badPq.join(", ")}`);
  }

  const lakeGraph = walkGraph("dist/lake.js");
  const badLakeNode = [...lakeGraph.externals].filter((p) => p.startsWith("node:") || p === "fs");
  const badLakeCompressors = [...lakeGraph.inputs].filter((inp) => /hyparquet-compressors|hysnappy|fzstd|wasm/i.test(inp));
  const badLakeAws = [
    ...[...lakeGraph.inputs].filter((inp) => /@aws-sdk/i.test(inp)),
    ...[...lakeGraph.externals].filter((p) => /@aws-sdk/i.test(p)),
  ];
  const badLakeArrow = [
    ...[...lakeGraph.inputs].filter((inp) => inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)),
    ...[...lakeGraph.externals].filter((p) => p === "./arrow.js" || /arrow|flechette/i.test(p)),
  ];
  if (badLakeNode.length > 0) throw new Error(`dist/lake.js pulled in Node built-ins: ${badLakeNode.join(", ")}`);
  if (badLakeCompressors.length > 0) throw new Error(`dist/lake.js pulled in forbidden compressor/Wasm modules: ${badLakeCompressors.join(", ")}`);
  if (badLakeAws.length > 0) throw new Error(`dist/lake.js pulled in @aws-sdk modules: ${badLakeAws.join(", ")}`);
  if (badLakeArrow.length > 0) throw new Error(`dist/lake.js pulled in Arrow/Flechette modules: ${badLakeArrow.join(", ")}`);

  const receiptGraph = walkGraph("dist/receipt.js");
  const badReceiptNode = [...receiptGraph.externals].filter((p) => p.startsWith("node:") || p === "fs");
  const badReceiptCompiler = [...receiptGraph.inputs].filter((inp) => SEALED_FORBIDDEN_COMPILER.some((c) => inp.endsWith(c)));
  const badReceiptArrow = [
    ...[...receiptGraph.inputs].filter((inp) => inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)),
    ...[...receiptGraph.externals].filter((p) => p === "./arrow.js" || /arrow|flechette/i.test(p)),
  ];
  const badReceiptLake = [...receiptGraph.inputs].filter((inp) => /hyparquet|icebird/i.test(inp));
  if (badReceiptNode.length > 0) throw new Error(`dist/receipt.js pulled in Node built-ins: ${badReceiptNode.join(", ")}`);
  if (badReceiptCompiler.length > 0) throw new Error(`dist/receipt.js pulled in compiler modules: ${badReceiptCompiler.join(", ")}`);
  if (badReceiptArrow.length > 0) throw new Error(`dist/receipt.js pulled in Arrow/Flechette modules: ${badReceiptArrow.join(", ")}`);
  if (badReceiptLake.length > 0) throw new Error(`dist/receipt.js pulled in hyparquet/icebird modules: ${badReceiptLake.join(", ")}`);

  return { files: Object.keys(outputs), sealedCompilerFree, sealedArrowFree };
}

/** Extract runtime value export names from a `.d.ts` file (ignoring `export type` and `interface`/`type` declarations). */
function collectDtsValueExports(dtsPath: string, seen = new Set<string>()): Set<string> {
  const abs = resolve(dtsPath);
  if (seen.has(abs)) return new Set();
  seen.add(abs);
  const src = readFileSync(abs, "utf8");
  const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const names = new Set<string>();
  const hasMod = (node: ts.HasModifiers, kind: ts.SyntaxKind): boolean =>
    Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind));

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt) && hasMod(stmt, ts.SyntaxKind.ExportKeyword)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) names.add(decl.name.text);
      }
    } else if (ts.isFunctionDeclaration(stmt) && hasMod(stmt, ts.SyntaxKind.ExportKeyword)) {
      if (hasMod(stmt, ts.SyntaxKind.DefaultKeyword)) names.add("default");
      else if (stmt.name) names.add(stmt.name.text);
    } else if (ts.isClassDeclaration(stmt) && hasMod(stmt, ts.SyntaxKind.ExportKeyword)) {
      if (hasMod(stmt, ts.SyntaxKind.DefaultKeyword)) names.add("default");
      else if (stmt.name) names.add(stmt.name.text);
    } else if (ts.isEnumDeclaration(stmt) && hasMod(stmt, ts.SyntaxKind.ExportKeyword)) {
      names.add(stmt.name.text);
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      names.add("default");
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (!el.isTypeOnly) names.add(el.name.text);
        }
      } else if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = stmt.moduleSpecifier.text.replace(/\.js$/, ".d.ts");
        for (const n of collectDtsValueExports(resolve(abs, "..", target), seen)) names.add(n);
      }
    }
  }
  return names;
}

function hasTopLevelAwait(node: ts.Node): boolean {
  if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && Boolean(node.awaitModifier))) {
    return true;
  }
  if (ts.isFunctionLike(node) || ts.isClassLike(node)) {
    return false;
  }
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && hasTopLevelAwait(child)) found = true;
  });
  return found;
}

function collectJsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(abs));
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(abs);
  }
  return out;
}

/**
 * Verify built `dist/` artifacts (#376, #414, #499):
 * 1. Exact runtime-to-`.d.ts` export parity across every `package.json` subpath export, plus `default`/`require` export validity.
 * 2. Zero top-level `await` across all built `dist/` `.js` modules so Node >= 22.18 `require(esm)` succeeds.
 * 3. Module scoping (`export {};`) on `dist/contracts.d.ts` and `dist/packs/*.d.ts`.
 * 4. `dist/cli.js` executable shebang, permissions, and shared chunks with `dist/index.js`.
 * 5. Type-check ESM and CommonJS consumers (`module: "NodeNext"` and `module: "CommonJS"`) on both TS 5.0 and TS 7.0.
 */
export async function verifyDist(): Promise<{ readonly subpathsChecked: number }> {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as {
    readonly exports: Readonly<
      Record<string, { readonly types: string; readonly import: string; readonly default?: string; readonly require?: string }>
    >;
  };

  let subpathsChecked = 0;
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (subpath === "./ts-plugin") {
      if (!target.require || !existsSync(resolve(ROOT, target.require))) {
        throw new Error(`Export ${subpath} must provide an existing "require" target (got ${JSON.stringify(target.require)}).`);
      }
    } else if (target.default !== target.import) {
      throw new Error(
        `Export ${subpath} must set "default" equal to "import" (${JSON.stringify(target.import)}), got ${JSON.stringify(target.default)}.`,
      );
    }

    const jsPath = resolve(ROOT, target.import);
    const dtsPath = resolve(ROOT, target.types);
    const mod = (await import(`${pathToFileURL(jsPath).href}?verify=${Date.now()}`)) as Record<string, unknown>;
    const runtimeNames = new Set(Object.keys(mod));
    const dtsNames = collectDtsValueExports(dtsPath);

    const missingInDts = [...runtimeNames].filter((n) => !dtsNames.has(n)).sort();
    const extraInDts = [...dtsNames].filter((n) => !runtimeNames.has(n)).sort();
    if (missingInDts.length > 0 || extraInDts.length > 0) {
      throw new Error(
        `Export parity mismatch for ${subpath} (${target.import} vs ${target.types}):` +
          (missingInDts.length ? ` missing in .d.ts: [${missingInDts.join(", ")}]` : "") +
          (extraInDts.length ? ` missing at runtime: [${extraInDts.join(", ")}]` : ""),
      );
    }
    subpathsChecked++;
  }

  for (const jsFile of collectJsFiles(DIST)) {
    const srcText = readFileSync(jsFile, "utf8");
    const sf = ts.createSourceFile(jsFile, srcText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    if (hasTopLevelAwait(sf)) {
      throw new Error(`Built module ${jsFile} contains top-level await, which breaks Node CJS require().`);
    }
  }

  for (const rel of ["contracts.d.ts", ...PACK_NAMES.map((n) => `packs/${n}.d.ts`)]) {
    const text = readFileSync(resolve(DIST, rel), "utf8");
    if (!/(?:^|\n)export\s*\{\s*\};\s*$/.test(text)) {
      throw new Error(`dist/${rel} must end with \`export {};\` so internal helper types do not leak.`);
    }
  }

  const cliPath = resolve(DIST, "cli.js");
  const cliText = readFileSync(cliPath, "utf8");
  if (!cliText.startsWith("#!/usr/bin/env node\n")) {
    throw new Error("dist/cli.js must start with #!/usr/bin/env node");
  }
  if ((statSync(cliPath).mode & 0o111) === 0) {
    throw new Error("dist/cli.js must have executable permission bits (0755)");
  }
  if (!cliText.includes("./chunks/")) {
    throw new Error("dist/cli.js must import shared chunks from ./chunks/ to share Fr and ChdfError with dist/index.js");
  }
  if (/\bclass\s+(?:Fr|ChdfError)\b/.test(cliText)) {
    throw new Error("dist/cli.js must not bundle a private copy of Fr or ChdfError");
  }

  const guideText = readFileSync(resolve(DIST, "guide.js"), "utf8");
  if (guideText.includes('"binary":') || guideText.includes('"unary":')) {
    throw new Error("dist/guide.js must not bundle unused types.binary / types.unary tables");
  }

  // Verify published `dist/packs/*.js` tree-shaking (#668): single-export imports must eliminate
  // unused sibling registrations and keep `{ sharpe }` within the 40 KB gzip ceiling.
  await verifyPackTreeShaking(ROOT);

  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-verify-dts-"));
  try {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "verify-dts", type: "module" }), "utf8");
    const indexSpecifier = resolve(DIST, "index.js").replace(/\\/g, "/");
    const chdbSpecifier = resolve(DIST, "chdb.js").replace(/\\/g, "/");
    const sealedSpecifier = resolve(DIST, "sealed.js").replace(/\\/g, "/");
    const sealSpecifier = resolve(DIST, "seal.js").replace(/\\/g, "/");
    const sourcesSpecifier = resolve(DIST, "sources.js").replace(/\\/g, "/");
    const ioSpecifier = resolve(DIST, "io.js").replace(/\\/g, "/");
    const mcpSpecifier = resolve(DIST, "mcp.js").replace(/\\/g, "/");
    const ddlSpecifier = resolve(DIST, "ddl.js").replace(/\\/g, "/");
    const reactSpecifier = resolve(DIST, "react.js").replace(/\\/g, "/");
    const parquetSpecifier = resolve(DIST, "parquet.js").replace(/\\/g, "/");
    const ossieSpecifier = resolve(DIST, "ossie.js").replace(/\\/g, "/");
    const contractsSpecifier = resolve(DIST, "contracts-odcs.js").replace(/\\/g, "/");
    const audienceSpecifier = resolve(DIST, "audience.js").replace(/\\/g, "/");
    const lakeSpecifier = resolve(DIST, "lake.js").replace(/\\/g, "/");
    const receiptSpecifier = resolve(DIST, "receipt.js").replace(/\\/g, "/");
    const qfSpecifier = resolve(DIST, "packs/qf.js").replace(/\\/g, "/");
    writeFileSync(
      join(tmpDir, "check.ts"),
      `import { now, ChdfError, tableRef, t, count, semanticOverlay, type AnyConnection, type Catalog, type ColType, type Connection, type TArray, type TFloat, type TInt, type TStr, type Table } from ${JSON.stringify(indexSpecifier)};
import type { ChdbModuleLike, ChdbSessionLike, ChdbTransportOptions, ConnectLocalOptions, LocalConnection } from ${JSON.stringify(chdbSpecifier)};
import { fromOssie, toOssie, type OssieDocument, type OssieImportResult } from ${JSON.stringify(ossieSpecifier)};
import { compileDataChecks, fromOdcs, runDataChecks, toOdcs, type DataCheck, type DataCheckReport, type OdcsDocument, type OdcsImportResult } from ${JSON.stringify(contractsSpecifier)};
import { defineAudienceView, defineChdfExploreElement, renderAudienceHtml, type AudienceView, type AudienceViewSpec, type DefineChdfExploreResult, type RenderAudienceOptions } from ${JSON.stringify(audienceSpecifier)};
import { adaptiveExecute, openIcebergTable, type AdaptiveExecuteResult, type IcebergLocalFrame, type IcebergScanStats } from ${JSON.stringify(lakeSpecifier)};
import { GENESIS_RECEIPT_HASH, canonicalJson, createReceipt, createReceiptAsync, createReceiptLedger, hashPayload, verifyReceipt, verifyReceiptAsync, verifyReceiptChain, verifyReceiptChainAsync, type AnalyticalReceipt, type ReceiptChainVerificationResult, type ReceiptLedger, type ReceiptVerificationResult } from ${JSON.stringify(receiptSpecifier)};
import {
  createSealedClient,
  createSealedHandler,
  migrateManifest,
  signManifest,
  verifyManifest,
  verifyManifestSignature,
  type CorsOptions,
  type EndpointSpec,
  type EndpointSpecInput,
  type ManifestSignature,
  type SealedAuthorizeResult,
  type SealedClient,
  type SealedHandlerOptions,
} from ${JSON.stringify(sealedSpecifier)};
import { seal, sealedTypesOf, synthesizeMv, type MvSynthesisOptions, type MvSynthesisResult, type SealableQuery, type SealOptions, type SealTargetOutput } from ${JSON.stringify(sealSpecifier)};
import {
  basin,
  basinCatalogDDL,
  catalogTable,
  deltaLake,
  file,
  iceberg,
  mysql,
  postgres,
  pullIcebergRestCatalog,
  s3,
  s3Expr,
  s3Tables,
  sqlite,
  url,
} from ${JSON.stringify(sourcesSpecifier)};
import {
  parquetToLocal,
  readParquet,
  readParquetMetadata,
  writeParquet,
  type ParquetFileMetadata,
  type ParquetReadOptions,
  type ParquetWriteOptions,
} from ${JSON.stringify(parquetSpecifier)};
import {
  fromArrow,
  fromCsv,
  fromJson,
  fromRows,
  fromTsv,
  toJsonSchema,
  toMarkdown,
  toSerializableRows,
  type FromArrowOptions,
  type JsonSchema,
  type JsonSchemaInput,
  type JsonSchemaObject,
  type JsonSchemaOptions,
  type QueryJsonSchema,
  type SerializableRowsOptions,
  type TableMarkdownOptions,
} from ${JSON.stringify(ioSpecifier)};
import {
  createMcpHandler,
  createMcpServer,
  evaluateVerifiedQueries,
  executeLlmToolCall,
  serveMcpStdio,
  toAiTools,
  toLlmTools,
  type AiTool,
  type EvaluatedVerifiedQuery,
  type LlmToolCall,
  type LlmToolDefinition,
  type McpAuthContext,
  type McpHandlerOptions,
  type McpOAuthOptions,
  type McpServer,
  type McpServerOptions,
  type VerifiedQueryEntry,
} from ${JSON.stringify(mcpSpecifier)};
import {
  defineTable,
  executeDdlStatements,
  mapToLocalEngine,
  planMigration,
  seedCatalog,
  snapshotFromTables,
  snapshotToDdl,
  type DefinedTable,
  type MigrationPlan,
  type SeedCatalogOptions,
  type SeedCatalogResult,
  type SnapshotDdlPlan,
} from ${JSON.stringify(ddlSpecifier)};
import {
  createSealedResource,
  sealedInfiniteQueryOptions,
  sealedQueryKey,
  sealedQueryOptions,
  type SealedInfiniteQueryOptions,
  type SealedQueryKey,
  type SealedQueryOptions,
  type SealedResource,
} from ${JSON.stringify(reactSpecifier)};
import { sharpe, calmar, bsGreeks, skewness, kurtosis, diff, impliedVol, portfolioReturns, stressGrid, qf, type SharpeOptions, type CalmarOptions, type QfNamespace } from ${JSON.stringify(qfSpecifier)};

type AssertExact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : never;
type SchemaOfTable<Tbl> = Tbl extends Table<infer S> ? S : never;

const tNow = now();
const err = new ChdfError("E-SERVER", "boom", {
  suggestion: "try again",
  verb: 2,
  expression: "r.x.add(1)",
  server: { code: 62, message: "syntax", queryId: "q-1" },
});
const suggestion: string = err.suggestion;
const verb: number | undefined = err.verb;
const exprText: string | undefined = err.expression;
const srv: { readonly code: number; readonly message: string; readonly queryId: string } | undefined = err.server;
const est = err.estimate;
const path = err.path;
// @ts-expect-error ChdfError does not have a \`fix\` property (#414)
const badFix = err.fix;

const mod: ChdbModuleLike | undefined = undefined;
const sess: ChdbSessionLike | undefined = undefined;
const tOpts: ChdbTransportOptions = { chdbModule: mod, database: "analytics", settings: { max_threads: 2, enable_analyzer: true } };
const cOpts: ConnectLocalOptions = { chdbModule: mod, database: "analytics", settings: { max_threads: 2 } };
const localConnCheck = async (c: LocalConnection): Promise<void> => {
  const f1 = await c.file("trades.parquet");
  const f2 = await c.s3("https://bucket.s3.amazonaws.com/a.parquet", { auth: { kind: "nosign" } });
  const f3 = await c.sqlite("app.db", "users");
  const f4 = await s3Tables(c, { database: "cat", namespace: "ns", table: "t" });
  const f5 = await catalogTable(c, { database: "cat", namespace: "ns", table: "t", columns: { id: t.UInt64 } });
  const f6 = await c.r2({ accountId: "acc", bucket: "b", key: "a.parquet", auth: { kind: "nosign" }, columns: { id: t.UInt64 } });
  const f7 = await c.url("https://example.com/a.parquet", { columns: { id: t.UInt64 } });
  const f8 = await c.postgres({ namedCollection: "pg", table: "orders", columns: { id: t.UInt64 } });
  const f9 = await c.mysql({ namedCollection: "my", table: "events", columns: { id: t.UInt64 } });
  const f10 = await c.iceberg({ namedCollection: "ic", columns: { id: t.UInt64 } });
  const f11 = await c.icebergS3({ url: "https://bucket.s3.amazonaws.com/ice", auth: { kind: "nosign" }, columns: { id: t.UInt64 } });
  const f12 = await c.deltaLake({ namedCollection: "dl", columns: { id: t.UInt64 } });
  const seedOpts: SeedCatalogOptions = { localEngines: true, targetDatabase: "dev_local" };
  const seeded: SeedCatalogResult = await c.seedCatalog(snapshotFromTables([]), seedOpts);
  void [f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11, f12, seeded];
};
const offlineSourcesCheck = () => [
  file("trades.parquet", { columns: { id: t.UInt64 } }),
  url("https://example.com/a.parquet"),
  sqlite("app.db", "users"),
  s3("https://bucket.s3.amazonaws.com/a.parquet", { auth: { kind: "nosign" } }),
  s3Expr("https://bucket.s3.amazonaws.com/a.parquet"),
  postgres({ namedCollection: "pg", table: "orders" }),
  mysql({ namedCollection: "my", table: "events" }),
  iceberg({ namedCollection: "ic" }),
  deltaLake({ namedCollection: "dl" }),
];
void [localConnCheck, offlineSourcesCheck];
const srOpts: SerializableRowsOptions = { bigintAsString: "always" };
const mdOpts: TableMarkdownOptions = { maxRows: 20 };
const ioCheck: [typeof toSerializableRows, typeof toMarkdown] = [toSerializableRows, toMarkdown];
const ioParityCheck = (bytes: Uint8Array) => {
  // ADR 0231 / ADR 0241: dist/io.d.ts must preserve inferred row/CSV/TSV/JSON/Arrow schemas (never drift to TAny/DynamicSchema)
  const rowsTbl = fromRows([{ price: 185.5, qty: 10, tags: ["a"] }]);
  type RowsSchema = SchemaOfTable<typeof rowsTbl>;
  const _rowsPrice: AssertExact<RowsSchema["price"], ColType<TFloat, false>> = true;
  const _rowsQty: AssertExact<RowsSchema["qty"], ColType<TFloat, false>> = true;
  const _rowsTags: AssertExact<RowsSchema["tags"], ColType<TArray<TStr, false>, false>> = true;
  // @ts-expect-error fromRows infers closed keys and rejects unknown columns
  rowsTbl.col("typo");

  const jsonTbl = fromJson([{ price: 185.5 }]);
  type JsonSchemaInferred = SchemaOfTable<typeof jsonTbl>;
  const _jsonPrice: AssertExact<JsonSchemaInferred["price"], ColType<TFloat, false>> = true;
  // @ts-expect-error fromJson infers closed keys from row arrays and rejects unknown columns
  jsonTbl.col("typo");

  const csvTbl = fromCsv("type,sales\\ndetached,250");
  type CsvKeys = keyof SchemaOfTable<typeof csvTbl>;
  const _csvKeys: AssertExact<CsvKeys, "type" | "sales"> = true;
  const _csvType = csvTbl.col("type");
  const _csvSales = csvTbl.col("sales");
  // @ts-expect-error fromCsv infers header keys and rejects unknown columns
  csvTbl.col("typo");

  const tsvTbl = fromTsv("type\\tsales\\ndetached\\t250");
  type TsvKeys = keyof SchemaOfTable<typeof tsvTbl>;
  const _tsvKeys: AssertExact<TsvKeys, "type" | "sales"> = true;
  // @ts-expect-error fromTsv infers header keys and rejects unknown columns
  tsvTbl.col("typo");

  const arrowOpts: FromArrowOptions<{ readonly id: typeof t.Int64 }> = { columns: { id: t.Int64 } };
  const arrowTbl = fromArrow(bytes, { columns: { id: t.Int64 } });
  type ArrowSchema = SchemaOfTable<typeof arrowTbl>;
  const _arrowId: AssertExact<ArrowSchema["id"], ColType<TInt<64, true>, false>> = true;
  const _arrowVal: bigint = arrowTbl.col("id").get(0);
  // @ts-expect-error fromArrow({ columns }) rejects unknown columns
  arrowTbl.col("typo");

  return [_rowsPrice, _rowsQty, _rowsTags, _jsonPrice, _csvKeys, _csvType, _csvSales, _tsvKeys, arrowOpts, _arrowId, _arrowVal];
};
void srOpts;
void mdOpts;
void ioCheck;
void ioParityCheck;
const authResCheck: SealedAuthorizeResult | undefined = undefined;
void authResCheck;
const eps: readonly EndpointSpecInput[] = [];
const corsCfg: CorsOptions = { origin: "https://app.example.com", credentials: true };
const hOpts: SealedHandlerOptions = {
  url: "https://ch.example.invalid",
  waitEndOfQuery: false,
  arrow: true,
  timeout: "15s",
  headerTimeout: "5s",
  idleTimeout: "10s",
  cors: corsCfg,
  cacheableGet: "buffer",
  publicKey: "deadbeef".repeat(8),
};
const handler: (req: Request) => Promise<Response> = createSealedHandler(eps, hOpts);
const sigCheck: (m: unknown) => { readonly migrated: ReturnType<typeof migrateManifest>; readonly sig: ManifestSignature; readonly ok: boolean } = (m) => {
  const migrated = migrateManifest(m);
  const sig = signManifest(migrated, { key: "k", keyId: "prod" });
  const ok = verifyManifestSignature(migrated, sig, { key: "k", keyId: "prod" });
  verifyManifest(migrated, { signature: sig, verifyKey: "k", keyId: "prod" });
  const client: SealedClient = createSealedClient(migrated, {
    url: "https://gw.example.invalid",
    method: "auto",
    timeout: "10s",
    headerTimeout: "3s",
    idleTimeout: "5s",
  });
  void [client.one, client.maybeOne, client.scalar, client.stream, eps as readonly EndpointSpec[]];
  return { migrated, sig, ok };
};
const mvCheck: () => MvSynthesisResult = () => {
  const f = tableRef("d", "t", { k: t.String, x: t.Float64 }).groupBy("k").agg((r) => ({ n: count(), s: r.x.sum() }));
  const opts: MvSynthesisOptions = { database: "rollups", orderBy: ["k"] };
  const mv = synthesizeMv(f, opts);
  const sealedMv = seal({ q: f }, { targets: ["endpoints", "mv"], mvDatabase: "rollups", signKey: "secret" });
  const mvOut: SealTargetOutput | undefined = sealedMv.outputs?.mv;
  const parsedEps: readonly EndpointSpec[] | undefined = sealedMv.endpoints;
  const typesStr: string = sealedTypesOf(sealedMv.manifest, "SealedQueries");
  void [sealedMv.artifacts, mvOut, parsedEps, typesStr];
  return mv;
};
const qfCheck = () => {
  const s = sharpe({ returns: 1 as never });
  const c = calmar({ returns: 1 as never, drawdown: 1 as never, method: "cagr" });
  const ns: QfNamespace = qf;
  const opts: SharpeOptions & CalmarOptions = { returns: 1 as never, drawdown: 1 as never, riskFree: 0, method: "cagr" };
  return [s, c, ns, opts, bsGreeks, skewness, kurtosis, diff, impliedVol, portfolioReturns, stressGrid];
};
const jsonSchemaCheck = (): readonly [QueryJsonSchema, JsonSchemaObject, JsonSchema, JsonSchemaInput, JsonSchemaOptions] => {
  const f = tableRef("d", "t", { k: t.String, x: t.Float64 }).select("k", "x");
  const compiled: JsonSchemaInput = f.sql();
  const sOpts: JsonSchemaOptions = { draft: "2020-12", bigintAsString: "unsafe", additionalProperties: false };
  const qSchema: QueryJsonSchema = toJsonSchema(compiled, sOpts);
  const obj: JsonSchemaObject = qSchema.parameters;
  const node: JsonSchema = qSchema.row;
  return [qSchema, obj, node, compiled, sOpts];
};
const mcpCheck = () => {
  const vqr: readonly VerifiedQueryEntry[] = [{ id: "q1", question: "total rows", tags: ["ops"] }];
  const evalOut: readonly EvaluatedVerifiedQuery[] = evaluateVerifiedQueries(vqr);
  const mOpts: McpServerOptions = { maxRows: 50, maxScanRows: 10000, requireCausal: true, allowSafePlans: false, verifiedQueries: vqr };
  const srv2: McpServer = createMcpServer(mOpts);
  const oauth: McpOAuthOptions = { authorizationServers: ["https://auth.example.com"] };
  const hOpts2: McpHandlerOptions = {
    ...mOpts,
    path: "/mcp",
    cors: true,
    oauth,
    authorize: (): McpAuthContext => ({ tenantId: "t1" }),
  };
  const httpHandler: (req: Request) => Promise<Response> = createMcpHandler(hOpts2);
  const tools: readonly LlmToolDefinition[] = toLlmTools(mOpts, { provider: "openai" });
  const aiTools: Readonly<Record<string, AiTool>> = toAiTools(mOpts, { softScanRows: 1000 });
  const call: LlmToolCall = { name: "list_tables", arguments: {} };
  return [srv2, httpHandler, serveMcpStdio, executeLlmToolCall, tools, aiTools, evalOut, call];
};
const ddlCheck = () => {
  const tbl: DefinedTable<{ ts: ReturnType<typeof t.DateTime64>; sym: typeof t.String }> = defineTable({
    database: "m",
    name: "e",
    columns: { ts: t.DateTime64(3), sym: t.String },
    engine: "MergeTree",
    orderBy: ["sym", "ts"],
  });
  const snap = snapshotFromTables([tbl]);
  const ddlPlan: SnapshotDdlPlan = snapshotToDdl(snap);
  const migPlan: MigrationPlan = planMigration(snap, [tbl]);
  const seedFn: (conn: unknown, s: typeof snap) => Promise<SeedCatalogResult> = seedCatalog;
  return [tbl, snap, ddlPlan, migPlan, mapToLocalEngine("SharedMergeTree"), executeDdlStatements, seedFn];
};
const reactCheck = () => {
  const k: SealedQueryKey = sealedQueryKey("q", { n: 1n });
  const runner = { run: async () => { throw new Error("unused"); } };
  const qo: SealedQueryOptions = sealedQueryOptions(runner, "q", { a: "x" }, { staleTime: 1000 });
  const iqo: SealedInfiniteQueryOptions = sealedInfiniteQueryOptions(runner, "q", {
    cursorKeys: ["id"],
    mapCursorParams: () => undefined,
  });
  const res: SealedResource = createSealedResource(runner, "q");
  return [k, qo, iqo, res];
};
const varianceCheck = (
  typedCat: Catalog<
    { readonly shop: { readonly orders: { readonly id: ColType<TInt<32, false>, false>; readonly sym: ColType<TStr, false>; readonly amt: ColType<TFloat, false> } } },
    { readonly shop: { readonly orders: { readonly entityKeys: "sym"; readonly measures: "rev"; readonly measureTypes: { readonly rev: ColType<TFloat, false> } } } }
  >,
  typedConn: Connection<
    { readonly shop: { readonly orders: { readonly id: ColType<TInt<32, false>, false>; readonly sym: ColType<TStr, false>; readonly amt: ColType<TFloat, false> } } },
    { readonly shop: { readonly orders: { readonly entityKeys: "sym"; readonly measures: "rev"; readonly measureTypes: { readonly rev: ColType<TFloat, false> } } } }
  >,
) => {
  const anyConn: AnyConnection = typedConn;
  const mcpFromCat: McpServerOptions = { catalog: typedCat, maxRows: 25 };
  const mcpFromConn: McpServerOptions = { conn: typedConn, maxRows: 25 };
  const sealOpts: SealOptions = { target: "endpoints", catalog: typedCat };
  const mvOpts: MvSynthesisOptions = { catalog: typedCat, orderBy: ["sym"] };
  const sealFactory: SealableQuery = (c: typeof typedCat) => c.db.shop.orders;
  const ov = semanticOverlay(typedCat, { shop: { orders: { measures: { total: (r) => r.amt.sum() } } } });
  const srcPromise = s3(typedConn, "https://bucket.s3.amazonaws.com/a.parquet", { auth: { kind: "nosign" } });
  return [anyConn, createMcpServer(mcpFromCat), createMcpServer(mcpFromConn), sealOpts, mvOpts, sealFactory, ov, srcPromise];
};
const parquetCheck = async (bytes: Uint8Array): Promise<readonly [ParquetFileMetadata, ParquetReadOptions, ParquetWriteOptions]> => {
  const wOpts: ParquetWriteOptions = { codec: "SNAPPY" };
  const rOpts: ParquetReadOptions = { columns: ["id"], rowStart: 0, rowEnd: 10 };
  const outBytes: Uint8Array = writeParquet([{ id: 1, name: "a" }], wOpts);
  const meta = await readParquetMetadata(outBytes);
  const tbl = await readParquet(bytes, rOpts);
  const lf = await parquetToLocal(bytes, rOpts);
  void [tbl, lf, basin, basinCatalogDDL, pullIcebergRestCatalog];
  return [meta, rOpts, wOpts];
};
const ossieContractsCheck = async (): Promise<readonly [OssieDocument, OssieImportResult, OdcsDocument, OdcsImportResult, DataCheckReport]> => {
  const ov = semanticOverlay({ d: { t: tableRef("d", "t", { id: t.UInt64, ts: t.DateTime("UTC"), x: t.Float64 }) } }, {
    d: { t: { measures: { total: (r) => r.x.sum() } } },
  });
  const oDoc = toOssie(ov, { name: "m" }) as OssieDocument;
  const oRes = fromOssie(oDoc);
  const cDoc = toOdcs({ database: "d", table: "t", columns: { id: t.UInt64, x: t.Float64 }, primaryKey: ["id"] });
  const cRes = fromOdcs(cDoc);
  const chks: readonly DataCheck[] = [{ kind: "nullRate", column: "x", maxRate: 0.1 }];
  const compiled = compileDataChecks("d.t", chks);
  void compiled;
  const rep = await runDataChecks("d.t", chks, { connection: { query: async () => ({ data: [] }) } });
  return [oDoc, oRes, cDoc, cRes, rep];
};
const audienceCheck = (): readonly [AudienceView, string, DefineChdfExploreResult] => {
  const spec: AudienceViewSpec = { title: "Check", sections: [{ body: "Metric {{metric:q.x}}" }] };
  const view = defineAudienceView(spec);
  const opts: RenderAudienceOptions = { strict: true };
  const html = renderAudienceHtml(view, { q: [{ x: 1 }] }, opts);
  const elRes = defineChdfExploreElement("chdf-explore");
  return [view, html, elRes];
};
const lakeCheck = async (): Promise<readonly [typeof openIcebergTable, typeof adaptiveExecute, IcebergLocalFrame | undefined, IcebergScanStats | undefined, AdaptiveExecuteResult | undefined]> => {
  return [openIcebergTable, adaptiveExecute, undefined, undefined, undefined];
};
const receiptCheck = async (): Promise<readonly [string, string, AnalyticalReceipt<{ ok: true }>, ReceiptVerificationResult, ReceiptChainVerificationResult, ReceiptLedger]> => {
  const j = canonicalJson({ b: 2, a: 1 });
  const h = hashPayload({ ok: true });
  const r = createReceipt({ payload: { ok: true as const }, issuedAt: "2027-01-01T00:00:00.000Z", prevHash: GENESIS_RECEIPT_HASH, key: "k", decision: "ALLOW" });
  const rAsync = await createReceiptAsync({ payload: { ok: true as const }, issuedAt: "2027-01-01T00:00:00.000Z", key: "k" });
  const v = verifyReceipt(r, { key: "k" });
  const vAsync = await verifyReceiptAsync(rAsync, { key: "k" });
  const vc = verifyReceiptChain([r], { key: "k" });
  const vcAsync = await verifyReceiptChainAsync([rAsync], { key: "k" });
  const ledger = createReceiptLedger({ key: "k" });
  void [h, vAsync, vcAsync];
  return [j, h, r, v, vc, ledger];
};
void [tNow, suggestion, verb, exprText, srv, est, path, badFix, sess, tOpts, cOpts, handler, sigCheck, mvCheck, qfCheck, jsonSchemaCheck, mcpCheck, ddlCheck, reactCheck, varianceCheck, parquetCheck, ossieContractsCheck, audienceCheck, lakeCheck, receiptCheck];
`,
      "utf8",
    );
    writeFileSync(
      join(tmpDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          target: "es2022",
          module: "nodenext",
          moduleResolution: "nodenext",
          lib: ["es2022", "dom"],
          skipLibCheck: false,
        },
        files: ["check.ts"],
      }),
      "utf8",
    );
    const ts5Bin = resolve(ROOT, "node_modules/ts-floor/bin/tsc");
    const ts7Bin = resolve(ROOT, "node_modules/typescript/bin/tsc");
    for (const [label, tscBin] of [
      ["TS 5.0 (floor)", ts5Bin],
      ["TS 7.0 (current)", ts7Bin],
    ] as const) {
      try {
        execFileSync(process.execPath, [tscBin, "-p", join(tmpDir, "tsconfig.json"), "--pretty", "false"], {
          cwd: tmpDir,
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch (err: unknown) {
        const e = err as { stdout?: string; stderr?: string };
        throw new Error(`dist declaration verify failed on ${label}:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
      }
    }

    // Verify CommonJS consumer declaration resolution across TS 7.0 (`module: "NodeNext"` and `module: "CommonJS"`)
    // and TS 5.0 floor (`module: "NodeNext"` and `module: "CommonJS"` with `moduleResolution: "NodeNext"` via `await import()`).
    const cjsDir = join(tmpDir, "cjs-consumer");
    const cjsPkgDir = join(cjsDir, "node_modules", "@chdf", "chdf");
    mkdirSync(cjsPkgDir, { recursive: true });
    copyFileSync(resolve(ROOT, "package.json"), join(cjsPkgDir, "package.json"));
    cpSync(DIST, join(cjsPkgDir, "dist"), { recursive: true });
    writeFileSync(join(cjsDir, "package.json"), JSON.stringify({ name: "verify-cjs", type: "commonjs" }), "utf8");

    writeFileSync(
      join(cjsDir, "cjs-static.ts"),
      `import { tableRef, t, count, type CompiledQuery } from "@chdf/chdf";
import { createSealedClient, createSealedHandler, type SealedClient } from "@chdf/chdf/sealed";
import { seal, type SealOutput } from "@chdf/chdf/seal";
import { encodeArrowStream } from "@chdf/chdf/arrow";
import { fromCsv, toJson } from "@chdf/chdf/io";
import { help } from "@chdf/chdf/guide";
import "@chdf/chdf/guide/packs";
import { sharpe } from "@chdf/chdf/packs/qf";
import { fileExpr } from "@chdf/chdf/sources";
import { writeParquet } from "@chdf/chdf/parquet";
import { fromOssie, toOssie } from "@chdf/chdf/ossie";
import { compileDataChecks, fromOdcs, toOdcs } from "@chdf/chdf/contracts";
import { defineAudienceView, defineChdfExploreElement, renderAudienceHtml } from "@chdf/chdf/audience";
import { adaptiveExecute, openIcebergTable } from "@chdf/chdf/lake";
import { createReceipt, verifyReceiptChain } from "@chdf/chdf/receipt";
import type { ChdbModuleLike } from "@chdf/chdf/chdb";

const f = tableRef("d", "t", { k: t.String, x: t.Float64 }).groupBy("k").agg((r) => ({ n: count(), s: r.x.sum() }));
const compiled: CompiledQuery = f.sql();
const out: SealOutput = seal({ q: f }, { target: "endpoints" });
const client: SealedClient = createSealedClient(out.manifest, { url: "https://example.invalid" });
const handler = createSealedHandler(out.serverArtifact, { url: "https://example.invalid" });
const tbl = fromCsv("k,x\\na,1\\n");
const json = toJson(tbl);
const ipc = encodeArrowStream(tbl);
const pq = writeParquet(tbl);
const doc = help("wavg");
const expr = fileExpr("a.parquet");
const mod: ChdbModuleLike | undefined = undefined;
void [compiled, client, handler, json, ipc, pq, doc, sharpe, expr, mod, fromOssie, toOssie, fromOdcs, toOdcs, compileDataChecks, defineAudienceView, renderAudienceHtml, defineChdfExploreElement, openIcebergTable, adaptiveExecute, createReceipt, verifyReceiptChain];
`,
      "utf8",
    );

    writeFileSync(
      join(cjsDir, "cjs-req.ts"),
      `import chdf = require("@chdf/chdf");
import sealed = require("@chdf/chdf/sealed");
import sealMod = require("@chdf/chdf/seal");
import io = require("@chdf/chdf/io");
import arrow = require("@chdf/chdf/arrow");
import guide = require("@chdf/chdf/guide");
import qfMod = require("@chdf/chdf/packs/qf");
import sources = require("@chdf/chdf/sources");
import parquet = require("@chdf/chdf/parquet");
import ossie = require("@chdf/chdf/ossie");
import contracts = require("@chdf/chdf/contracts");
import audience = require("@chdf/chdf/audience");
import lake = require("@chdf/chdf/lake");
import receipt = require("@chdf/chdf/receipt");
import chdb = require("@chdf/chdf/chdb");

const f = chdf.tableRef("d", "t", { k: chdf.t.String });
const q: chdf.CompiledQuery = f.sql();
const tbl = io.fromCsv("k\\na\\n");
const ipc = arrow.encodeArrowStream(tbl);
const pq = parquet.writeParquet(tbl);
const out = sealMod.seal({ q: f }, { target: "endpoints" });
const client: sealed.SealedClient = sealed.createSealedClient(out.manifest, { url: "https://example.invalid" });
void [q, ipc, pq, client, guide.help, qfMod.sharpe, sources.fileExpr, chdb.createChdbTransport, ossie.fromOssie, contracts.fromOdcs, audience.defineAudienceView, lake.openIcebergTable, receipt.createReceipt];
`,
      "utf8",
    );

    writeFileSync(
      join(cjsDir, "cjs-dyn.ts"),
      `export async function verifyCjsDyn() {
  const chdf = await import("@chdf/chdf");
  const sealed = await import("@chdf/chdf/sealed");
  const sealMod = await import("@chdf/chdf/seal");
  const io = await import("@chdf/chdf/io");
  const arrow = await import("@chdf/chdf/arrow");
  const guide = await import("@chdf/chdf/guide");
  await import("@chdf/chdf/guide/packs");
  const qfMod = await import("@chdf/chdf/packs/qf");
  const sources = await import("@chdf/chdf/sources");
  const parquet = await import("@chdf/chdf/parquet");
  const ossie = await import("@chdf/chdf/ossie");
  const contracts = await import("@chdf/chdf/contracts");
  const audience = await import("@chdf/chdf/audience");
  const lake = await import("@chdf/chdf/lake");
  const receipt = await import("@chdf/chdf/receipt");
  const chdb = await import("@chdf/chdf/chdb");

  const f = chdf.tableRef("d", "t", { k: chdf.t.String });
  const compiled = f.sql();
  const out = sealMod.seal({ q: f }, { target: "endpoints" });
  const client = sealed.createSealedClient(out.manifest, { url: "https://example.invalid" });
  const tbl = io.fromCsv("k\\na\\n");
  const ipc = arrow.encodeArrowStream(tbl);
  const pq = parquet.writeParquet(tbl);
  const tr = chdb.createChdbTransport({} as Parameters<typeof chdb.createChdbTransport>[0]);
  return [compiled, client, ipc, pq, guide.help("wavg"), qfMod.sharpe, sources.fileExpr("a.parquet"), tr, ossie.fromOssie, contracts.fromOdcs, audience.defineAudienceView, lake.openIcebergTable, receipt.createReceipt];
}
`,
      "utf8",
    );

    const cjsChecks: readonly {
      readonly label: string;
      readonly tscBin: string;
      readonly compilerOptions: Record<string, unknown>;
      readonly files: readonly string[];
    }[] = [
      {
        label: "TS 7.0 CJS (module: NodeNext)",
        tscBin: ts7Bin,
        compilerOptions: { module: "nodenext", moduleResolution: "nodenext" },
        files: ["cjs-static.ts", "cjs-req.ts", "cjs-dyn.ts"],
      },
      {
        label: "TS 7.0 CJS (module: CommonJS)",
        tscBin: ts7Bin,
        compilerOptions: { module: "commonjs" },
        files: ["cjs-static.ts", "cjs-req.ts", "cjs-dyn.ts"],
      },
      {
        label: "TS 5.0 CJS (module: NodeNext, dynamic import)",
        tscBin: ts5Bin,
        compilerOptions: { module: "nodenext", moduleResolution: "nodenext" },
        files: ["cjs-dyn.ts"],
      },
      {
        label: "TS 5.0 CJS (module: CommonJS, moduleResolution: NodeNext, dynamic import)",
        tscBin: ts5Bin,
        compilerOptions: { module: "commonjs", moduleResolution: "nodenext" },
        files: ["cjs-dyn.ts"],
      },
    ];

    for (const check of cjsChecks) {
      writeFileSync(
        join(cjsDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            noEmit: true,
            strict: true,
            target: "es2022",
            lib: ["es2022", "dom"],
            skipLibCheck: false,
            ...check.compilerOptions,
          },
          files: check.files,
        }),
        "utf8",
      );
      try {
        execFileSync(process.execPath, [check.tscBin, "-p", join(cjsDir, "tsconfig.json"), "--pretty", "false"], {
          cwd: cjsDir,
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch (err: unknown) {
        const e = err as { stdout?: string; stderr?: string };
        throw new Error(`dist CommonJS declaration verify failed on ${check.label}:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5. Neutral edge/browser runtime smoke test (no Node globals: process, Buffer, global removed).
  const { ByteWriter: EdgeByteWriter } = await import("hyparquet-writer/src/index.js");
  const { writeDataManifest: writeEdgeDataManifest } = await import("icebird/src/write/manifest.js");
  const { writeManifestList: writeEdgeManifestList } = await import("icebird/src/write/manifest-list.js");
  const reencodeEdgeAvroDeflate = (raw: Uint8Array): Uint8Array => {
    let pos = 4;
    const readZZ = (): number => {
      let r = 0;
      let s = 0;
      for (;;) {
        const b = raw[pos++]!;
        r |= (b & 0x7f) << s;
        if ((b & 0x80) === 0) return (r >>> 1) ^ -(r & 1);
        s += 7;
      }
    };
    const writeZZ = (dst: number[], n: number): void => {
      let zz = (n << 1) ^ (n >> 31);
      while ((zz & ~0x7f) !== 0) {
        dst.push((zz & 0x7f) | 0x80);
        zz >>>= 7;
      }
      dst.push(zz & 0x7f);
    };
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const entries: [string, Uint8Array][] = [];
    for (;;) {
      const cnt = readZZ();
      if (cnt === 0) break;
      if (cnt < 0) readZZ();
      for (let i = 0; i < Math.abs(cnt); i++) {
        const kl = readZZ();
        const k = dec.decode(raw.subarray(pos, pos + kl));
        pos += kl;
        const vl = readZZ();
        const v = raw.subarray(pos, pos + vl);
        pos += vl;
        entries.push([k, k === "avro.codec" ? enc.encode("deflate") : v]);
      }
    }
    const sync = raw.subarray(pos, pos + 16);
    pos += 16;
    const out: number[] = [0x4f, 0x62, 0x6a, 0x01];
    writeZZ(out, entries.length);
    for (const [k, v] of entries) {
      const kb = enc.encode(k);
      writeZZ(out, kb.byteLength);
      for (const b of kb) out.push(b);
      writeZZ(out, v.byteLength);
      for (const b of v) out.push(b);
    }
    out.push(0);
    for (const b of sync) out.push(b);
    while (pos < raw.byteLength) {
      const rc = readZZ();
      if (rc === 0) break;
      const bs = readZZ();
      const blk = raw.subarray(pos, pos + bs);
      pos += bs;
      const bSync = raw.subarray(pos, pos + 16);
      pos += 16;
      const comp = deflateRawSync(blk, { level: 6 });
      writeZZ(out, rc);
      writeZZ(out, comp.byteLength);
      for (const b of comp) out.push(b);
      for (const b of bSync) out.push(b);
    }
    return new Uint8Array(out);
  };
  const edgeDeflateSchema = {
    type: "struct" as const,
    "schema-id": 0,
    fields: [{ id: 1, name: "id", required: true, type: "int" as const }],
  };
  const edgeManifestWriter = new EdgeByteWriter();
  await writeEdgeDataManifest({
    writer: edgeManifestWriter,
    schema: edgeDeflateSchema,
    partitionSpec: { "spec-id": 0, fields: [] },
    snapshotId: 9n,
    dataFiles: [],
    formatVersion: 2,
  });
  const edgeManifestBytes = reencodeEdgeAvroDeflate(edgeManifestWriter.getBytes());
  const edgeManifestListWriter = new EdgeByteWriter();
  await writeEdgeManifestList({
    writer: edgeManifestListWriter,
    snapshotId: 9n,
    sequenceNumber: 1n,
    manifests: [
      {
        manifest_path: "https://edge.example.invalid/tbl/metadata/m1.avro",
        manifest_length: BigInt(edgeManifestBytes.byteLength),
        partition_spec_id: 0,
        content: 0,
        sequence_number: 1n,
        min_sequence_number: 1n,
        added_snapshot_id: 9n,
        added_files_count: 0,
        existing_files_count: 0,
        deleted_files_count: 0,
        added_rows_count: 0n,
        existing_rows_count: 0n,
        deleted_rows_count: 0n,
      },
    ],
    formatVersion: 2,
  });
  const edgeManifestListBytes = reencodeEdgeAvroDeflate(edgeManifestListWriter.getBytes());
  const edgeGzPlain = new TextEncoder().encode("neutral-edge-gzip-sync-check-".repeat(8));
  const edgeGzBytes = new Uint8Array(gzipSync(edgeGzPlain));
  const edgeMetaGzBytes = new Uint8Array(
    gzipSync(
      new TextEncoder().encode(
        JSON.stringify({
          "format-version": 2,
          "table-uuid": "00000000-0000-0000-0000-000000000002",
          location: "https://edge.example.invalid/tbl",
          "last-sequence-number": 1,
          "last-updated-ms": 1700000000000,
          "last-column-id": 1,
          "current-schema-id": 0,
          schemas: [edgeDeflateSchema],
          "default-spec-id": 0,
          "partition-specs": [{ "spec-id": 0, fields: [] }],
          "last-partition-id": 999,
          "default-sort-order-id": 0,
          "sort-orders": [{ "order-id": 0, fields: [] }],
          "current-snapshot-id": "9",
          snapshots: [
            {
              "snapshot-id": "9",
              "sequence-number": 1,
              "timestamp-ms": 1700000000000,
              "manifest-list": "https://edge.example.invalid/tbl/metadata/snap-9.avro",
              summary: { operation: "append" },
            },
          ],
        }),
      ),
    ),
  );
  const edgeScript = `
const distBase = ${JSON.stringify(pathToFileURL(DIST).href + "/")};
const origExit = process.exit.bind(process);
const origStderr = process.stderr.write.bind(process.stderr);
delete globalThis.process;
delete globalThis.Buffer;
delete globalThis.global;
// Node's built-in undici Request/Response internally calls Buffer.isBuffer; install minimal
// pure-JS Fetch classes so the entire test executes with process, Buffer, and global deleted.
class EdgeHeaders {
  #m = new Map();
  constructor(init) {
    if (init instanceof EdgeHeaders) {
      for (const [k, v] of init.entries()) this.set(k, v);
    } else if (init && typeof init === "object") {
      for (const [k, v] of Object.entries(init)) this.set(k, String(v));
    }
  }
  get(k) { return this.#m.get(String(k).toLowerCase()) ?? null; }
  set(k, v) { this.#m.set(String(k).toLowerCase(), String(v)); }
  has(k) { return this.#m.has(String(k).toLowerCase()); }
  entries() { return this.#m.entries(); }
  [Symbol.iterator]() { return this.#m.entries(); }
}
class EdgeRequest {
  constructor(url, init = {}) {
    this.url = String(url);
    this.method = String(init.method ?? "GET").toUpperCase();
    this.headers = new EdgeHeaders(init.headers);
    this._body = init.body ?? null;
  }
  async text() { return typeof this._body === "string" ? this._body : ""; }
  async json() { return JSON.parse(await this.text()); }
}
class EdgeResponse {
  constructor(body = null, init = {}) {
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new EdgeHeaders(init.headers);
    this._bytes = body instanceof Uint8Array ? body : typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(0);
    this.body = null;
  }
  async arrayBuffer() { return this._bytes.buffer.slice(this._bytes.byteOffset, this._bytes.byteOffset + this._bytes.byteLength); }
  async text() { return new TextDecoder().decode(this._bytes); }
  async json() { return JSON.parse(await this.text()); }
}
globalThis.Headers = EdgeHeaders;
globalThis.Request = EdgeRequest;
globalThis.Response = EdgeResponse;
try {
  if (typeof globalThis.process !== "undefined" || typeof globalThis.Buffer !== "undefined" || typeof globalThis.global !== "undefined") {
    throw new Error("Failed to strip Node globals for neutral runtime test");
  }
  const chdf = await import(distBase + "index.js");
  const sealMod = await import(distBase + "seal.js");
  const sealed = await import(distBase + "sealed.js");
  const arrow = await import(distBase + "arrow.js");
  const io = await import(distBase + "io.js");
  const parquet = await import(distBase + "parquet.js");
  const mosaic = await import(distBase + "mosaic.js");
  const ossie = await import(distBase + "ossie.js");
  const contracts = await import(distBase + "contracts-odcs.js");
  const audience = await import(distBase + "audience.js");
  const receipt = await import(distBase + "receipt.js");

  const r1 = receipt.createReceipt({ payload: { b: 2, a: 1 }, issuedAt: "2027-01-01T00:00:00.000Z", decision: "ALLOW", key: "edge-secret" });
  const r2 = receipt.createReceipt({ payload: { ok: false }, issuedAt: "2027-01-01T00:01:00.000Z", prevHash: r1.receiptHash, decision: "REFUSE", key: "edge-secret" });
  const rCheck = receipt.verifyReceiptChain([r1, r2], { key: "edge-secret", requireSignature: true });
  if (!rCheck.ok || rCheck.count !== 2 || rCheck.headHash !== r2.receiptHash) {
    throw new Error("receipt.js chain verification failed in edge smoke test");
  }

  const audView = audience.defineAudienceView({
    title: "Edge Report",
    sections: [{ heading: "KPI", body: "Total {{metric:edge_q.px | format=currency:USD}}\\n\\n{{table:edge_q}}\\n\\n{{chart:edge_q | y=px}}" }],
  });
  const audHtml = audience.renderAudienceHtml(audView, { edge_q: [{ sym: "SPY", px: 500 }] });
  if (!audHtml.includes("chdf-provenance") || !audHtml.includes("Content-Security-Policy") || !audHtml.includes("$500.00")) {
    throw new Error("renderAudienceHtml mismatch in edge smoke test");
  }
  const audEl = audience.defineChdfExploreElement();
  if (audEl.defined !== false || audEl.reason !== "customElements-unavailable") {
    throw new Error("defineChdfExploreElement should gracefully no-op in edge runtime without customElements");
  }
  const lake = await import(distBase + "lake.js");

  if (typeof lake.openIcebergTable !== "function" || typeof lake.adaptiveExecute !== "function") {
    throw new Error("lake.js missing openIcebergTable/adaptiveExecute exports in edge smoke test");
  }
  const emptyMeta = {
    "format-version": 2,
    "table-uuid": "00000000-0000-0000-0000-000000000001",
    location: "https://edge.example.invalid/tbl",
    "last-sequence-number": 0,
    "last-updated-ms": 1700000000000,
    "last-column-id": 1,
    "current-schema-id": 0,
    schemas: [{ type: "struct", "schema-id": 0, fields: [{ id: 1, name: "id", required: true, type: "int" }] }],
    "default-spec-id": 0,
    "partition-specs": [{ "spec-id": 0, fields: [] }],
    "last-partition-id": 999,
    "default-sort-order-id": 0,
    "sort-orders": [{ "order-id": 0, fields: [] }],
  };
  const edgeLake = await lake.openIcebergTable("https://edge.example.invalid/tbl/metadata/v1.metadata.json", {
    fetch: async () => new Response(JSON.stringify(emptyMeta), { status: 200, headers: { "content-type": "application/json" } }),
  });
  if (edgeLake.rowCount !== 0 || edgeLake.formatVersion !== 2 || edgeLake.then !== undefined) {
    throw new Error("openIcebergTable empty v2 table mismatch in edge smoke test");
  }
  const edgeFiles = new Map([
    ["https://edge.example.invalid/tbl/metadata/v2.metadata.json.gz", new Uint8Array(${JSON.stringify([...edgeMetaGzBytes])})],
    ["https://edge.example.invalid/tbl/metadata/snap-9.avro", new Uint8Array(${JSON.stringify([...edgeManifestListBytes])})],
    ["https://edge.example.invalid/tbl/metadata/m1.avro", new Uint8Array(${JSON.stringify([...edgeManifestBytes])})],
  ]);
  const prevEdgeDS = globalThis.DecompressionStream;
  Object.defineProperty(globalThis, "DecompressionStream", { value: undefined, configurable: true, writable: true });
  try {
    const edgeDeflateLake = await lake.openIcebergTable("https://edge.example.invalid/tbl/metadata/v2.metadata.json.gz", {
      fetch: async (url, init) => {
        const bytes = edgeFiles.get(String(url));
        if (!bytes) return new Response("Not Found", { status: 404 });
        const range = init?.headers ? new Headers(init.headers).get("range") : null;
        if (range) {
          const m = /^bytes=(\\d+)-(\\d*)$/.exec(range.trim());
          if (m) {
            const lo = Number(m[1]);
            const hi = m[2] ? Math.min(bytes.byteLength - 1, Number(m[2])) : bytes.byteLength - 1;
            const slice = bytes.slice(lo, hi + 1);
            return new Response(slice, {
              status: 206,
              headers: { "content-range": "bytes " + lo + "-" + hi + "/" + bytes.byteLength, "content-length": String(slice.byteLength) },
            });
          }
        }
        return new Response(bytes.slice(), { status: 200, headers: { "content-length": String(bytes.byteLength) } });
      },
    });
    if (edgeDeflateLake.totalManifests !== 1 || edgeDeflateLake.rowCount !== 0 || edgeDeflateLake.formatVersion !== 2) {
      throw new Error("openIcebergTable deflate Avro manifest decode mismatch in edge smoke test");
    }
    const edgeGzPlainBytes = new Uint8Array(${JSON.stringify([...edgeGzPlain])});
    const edgeGzIn = new Uint8Array(${JSON.stringify([...edgeGzBytes])});
    const edgeGzOut = parquet.PARQUET_COMPRESSORS.GZIP(edgeGzIn, edgeGzPlainBytes.byteLength);
    if (edgeGzOut.byteLength !== edgeGzPlainBytes.byteLength || edgeGzOut.some((b, i) => b !== edgeGzPlainBytes[i])) {
      throw new Error("PARQUET_COMPRESSORS.GZIP sync decode mismatch in edge smoke test");
    }
    const edgeGzAsyncOut = await parquet.decompressGzipAsync(edgeGzIn);
    if (edgeGzAsyncOut.byteLength !== edgeGzPlainBytes.byteLength || edgeGzAsyncOut.some((b, i) => b !== edgeGzPlainBytes[i])) {
      throw new Error("decompressGzipAsync fallback mismatch in edge smoke test");
    }
  } finally {
    Object.defineProperty(globalThis, "DecompressionStream", { value: prevEdgeDS, configurable: true, writable: true });
  }

  const ossieDoc = ossie.toOssie([{ database: "edge", table: "events", roles: { eventTime: "ts" } }], { name: "edge" });
  const ossieBack = ossie.fromOssie(ossieDoc);
  if (ossieBack.datasets[0].table !== "events") throw new Error("Ossie round-trip mismatch in edge smoke test");

  const odcsDoc = contracts.toOdcs({ database: "edge", table: "events", columns: { id: chdf.t.UInt64, px: chdf.t.Float64 }, primaryKey: ["id"] });
  const odcsBack = contracts.fromOdcs(odcsDoc);
  if (odcsBack.apiVersion !== "v3.2.0" || odcsBack.tables[0].table !== "events") throw new Error("ODCS round-trip mismatch in edge smoke test");
  const dc = contracts.compileDataChecks("edge.events", [{ kind: "regex", column: "id", pattern: "^[0-9]+$" }]);
  if (!dc.sql.includes("match(") || dc.params.length !== 1) throw new Error("compileDataChecks mismatch in edge smoke test");

  const frame = chdf.tableRef("edge", "events", { id: chdf.t.UInt64, px: chdf.t.Float64 })
    .final()
    .assign((r) => ({ tag: chdf.lit(null, chdf.t.String), doubled: r.px.mul(2) }));
  const compiled = frame.sql();
  if (!compiled.sql.includes("FINAL") || !compiled.sql.includes("CAST(NULL AS Nullable(String))")) {
    throw new Error("Unexpected SQL in edge smoke test: " + compiled.sql);
  }
  const srcText = chdf.toSource(frame.toIR());
  const back = chdf.parseSource(srcText, { mode: "safe" });
  if (chdf.planHash(back) !== chdf.planHash(frame.toIR())) {
    throw new Error("Source round-trip hash mismatch in edge smoke test");
  }

  const csvTable = io.fromCsv("sym,px\\nSPY,500\\nQQQ,400\\n");
  const localOut = chdf.toLocal(csvTable).filter((r) => r.px.gt(450)).collect();
  if (localOut.numRows !== 1) throw new Error("Expected 1 filtered row in edge toLocal()");
  if (Object.getPrototypeOf([...localOut.rows()][0]) !== Object.prototype) {
    throw new Error("Expected Table.rows() to yield plain Object.prototype rows in edge smoke test");
  }
  if (localOut.toJson() !== '[{"sym":"SPY","px":500}]' || localOut.toCsv() !== "sym,px\\nSPY,500" || localOut.toNdjson() !== '{"sym":"SPY","px":500}') {
    throw new Error("Unexpected Table serialization output in edge smoke test");
  }
  if (JSON.stringify(localOut.toSerializableRows()) !== '[{"sym":"SPY","px":500}]') {
    throw new Error("Unexpected Table.toSerializableRows() output in edge smoke test");
  }

  const arrowBytes = arrow.encodeArrowStream(localOut);
  const decoded = arrow.decodeArrowStream(arrowBytes, localOut.meta);
  if (decoded.numRows !== 1) throw new Error("Arrow round-trip mismatch in edge smoke test");

  const pqBytes = parquet.writeParquet(localOut, { codec: "SNAPPY" });
  const pqMeta = await parquet.readParquetMetadata(pqBytes);
  if (pqMeta.numRows !== 1 || pqMeta.columns.length !== 2) throw new Error("Parquet metadata mismatch in edge smoke test");
  const pqTable = await parquet.readParquet(pqBytes);
  if (pqTable.numRows !== 1 || [...pqTable.rows()][0].sym !== "SPY") throw new Error("Parquet round-trip mismatch in edge smoke test");
  const pqLocal = (await parquet.parquetToLocal(pqBytes)).collect();
  if (pqLocal.numRows !== 1) throw new Error("parquetToLocal mismatch in edge smoke test");

  const mvFrame = chdf.tableRef("edge", "metrics", { sym: chdf.t.String, px: chdf.t.Float64, qty: chdf.t.UInt32 })
    .groupBy("sym")
    .agg((r) => ({ n: chdf.count(), total: r.px.sum(), units: r.qty.sum() }));
  const mv = sealMod.synthesizeMv(mvFrame);
  if (!mv.tableDdl.includes("AggregatingMergeTree()") || !mv.viewDdl.includes("CREATE MATERIALIZED VIEW") || !mv.rollupReadSql.includes("sumMerge")) {
    throw new Error("Unexpected synthesizeMv() output in edge smoke test");
  }
  const incPlan = sealMod.planIncrementalization(mvFrame);
  if (incPlan.route !== "clickhouse-incremental-mv" || !incPlan.clickhouseMvSql) {
    throw new Error("Unexpected planIncrementalization() output in edge smoke test");
  }
  const felderaProg = sealMod.emitFelderaSql(mvFrame, { viewName: "edge_mv_v" });
  if (felderaProg.dialect !== "feldera-calcite-ansi" || !felderaProg.viewDdl.includes('CREATE MATERIALIZED VIEW "edge_mv_v"')) {
    throw new Error("Unexpected emitFelderaSql() output in edge smoke test");
  }
  const mvSealed = sealMod.seal({ by_sym: mvFrame }, { target: "mv", mvDatabase: "edge_mv" });
  if (!mvSealed.artifacts || !mvSealed.artifacts["mv.sql"] || !mvSealed.artifacts["mv-reads.sql"] || !mvSealed.artifacts["mv-catalog.json"]) {
    throw new Error("Missing MV artifacts in edge smoke test");
  }

  const out = sealMod.seal(
    { ping: frame.filter((r) => r.px.ge(chdf.param("minPx", chdf.t.Float64))) },
    { target: "endpoints", signKey: "edge-hmac-secret", signKeyId: "edge-k1" },
  );
  if (out.manifest.sealVersion !== "1.0") throw new Error("Expected sealVersion 1.0 in edge smoke test");
  if (!out.signature || out.signature.alg !== "hmac-sha256" || out.signature.keyId !== "edge-k1") {
    throw new Error("Expected detached HMAC signature from seal() in edge smoke test");
  }
  const verified = sealed.verifyManifest(out.manifest, {
    signature: out.signature,
    verifyKey: "edge-hmac-secret",
    keyId: "edge-k1",
  });
  const legacyRaw = { ...JSON.parse(JSON.stringify(out.manifest)), sealVersion: "0.5" };
  const migrated = sealed.migrateManifest(legacyRaw);
  if (migrated.sealVersion !== "1.0" || migrated.migratedFrom !== "0.5") {
    throw new Error("migrateManifest failed in edge smoke test");
  }
  const manualSig = sealed.signManifest(verified, { key: "edge-hmac-secret", keyId: "edge-k1" });
  if (!sealed.verifyManifestSignature(verified, manualSig, { key: "edge-hmac-secret", keyId: "edge-k1" })) {
    throw new Error("verifyManifestSignature failed in edge smoke test");
  }
  const bound = sealed.bindSealedParams(verified.queries[0], { minPx: 10 });
  if (bound.params.find((p) => p.name === "minPx")?.value !== "10") throw new Error("bindSealedParams failed in edge smoke test");
  const handler = sealed.createSealedHandler(out.serverArtifact, {
    url: "https://ch.example.invalid",
    fetch: async () => new Response(new Uint8Array([0]), { status: 200 }),
  });
  const badRes = await handler(new Request("https://app.example.invalid/unknown", { method: "POST" }));
  if (badRes.status !== 404) throw new Error("Expected 404 from createSealedHandler on unknown route");
  const okRes = await handler(new Request("https://app.example.invalid" + verified.queries[0].route + "?minPx=10", { method: "GET" }));
  if (okRes.status !== 200) throw new Error("Expected 200 from createSealedHandler on valid sealed route, got " + okRes.status);

  const staticOut = sealMod.seal(
    { edge_static: frame.select("id", "px") },
    { target: "static", staticData: { edge_static: [{ id: "1", px: 42 }] }, signKey: "edge-static-secret", signKeyId: "sk1" },
  );
  const staticCli = sealed.createStaticSealedClient(staticOut.staticBundle, { verifyKey: "edge-static-secret", keyId: "sk1" });
  const staticTbl = await staticCli.run("edge_static");
  if (staticTbl.numRows !== 1) throw new Error("Expected 1 row from createStaticSealedClient in edge smoke test");

  const mConn = mosaic.createHybridPreaggConnector([{ sym: "SPY", px: 500, num: 100, den: 2 }], {
    dimensions: ["sym"],
    measures: { px: "additive", rate: { kind: "ratio", numerator: "num", denominator: "den" } },
  });
  const mRows = await mConn.query({ type: "json", groupBy: ["sym"], measures: ["px", "rate"] });
  if (!Array.isArray(mRows) || mRows.length !== 1 || mRows[0].rate !== 50) {
    throw new Error("Mosaic hybrid pre-agg ratio calculation mismatch in edge smoke test");
  }
  const sp = mosaic.requestToSearchParams({ from: "events", by: ["sym"], limit: 10 });
  const reqBack = mosaic.searchParamsToRequest(sp);
  if (reqBack.from !== "events" || reqBack.limit !== 10) throw new Error("URL state round-trip mismatch in edge smoke test");
  const exploreHandler = mosaic.createExploreHandler([{ sym: "SPY", px: 500 }], { title: "Edge Explore" });
  const exploreRes = await exploreHandler(new Request("https://app.example.invalid/"));
  if (exploreRes.status !== 200 || !(await exploreRes.text()).includes("Edge Explore")) {
    throw new Error("createExploreHandler HTML response failed in edge smoke test");
  }
} catch (err) {
  origStderr(String(err?.stack ?? err) + "\\n");
  origExit(1);
}
`;
  try {
    execFileSync(process.execPath, ["--input-type=module", "-e", edgeScript], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string };
    throw new Error(`Neutral edge/browser runtime smoke test failed:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
  }

  return { subpathsChecked };
}

if (import.meta.main) {
  const t0 = performance.now();
  const res = await buildDist();
  const ms = Math.round(performance.now() - t0);
  console.log(
    `Built dist/ in ${ms} ms (${res.files.length} shared outputs + declarations; sealed compiler-free: ${res.sealedCompilerFree}, arrow-free: ${res.sealedArrowFree}).`,
  );
  if (process.argv.includes("--verify")) {
    const v0 = performance.now();
    const verified = await verifyDist();
    const vms = Math.round(performance.now() - v0);
    console.log(
      `Verified dist/ in ${vms} ms (${verified.subpathsChecked} subpath exports matched .d.ts 1:1; CLI shared chunks, TS 5.0 & TS 7.0 checks passed).`,
    );
  }
}
