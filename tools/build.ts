// Build script for release-ready npm packaging (`dist/*.js`, `dist/*.d.ts`, executable `dist/cli.js`).
//
// Design (decision 0097):
// - Bundles the 5 shared ESM entry points (`index`, `guide`, `arrow`, `sealed`, `seal`)
//   with `splitting: true` so shared singletons (`ChdfError`, `codec.ts` Arrow registry, `Ex`, `TableImpl`)
//   are identical across every sub-path import while `chdf/sealed` stays 100% compiler-free and Arrow-free.
// - Preserves `import "./arrow.js"` inside `dist/index.js` so `package.json`'s
//   `"sideEffects": ["./dist/arrow.js", "./src/arrow.ts"]` retains automatic ArrowStream registration
//   in downstream bundlers while keeping pure folded exports (`model`, `local`, `source`, `ts`, `exact`)
//   tree-shakeable when unused.
// - Bundles `cli.js` as a standalone Node >=22 executable with `#!/usr/bin/env node` and mode 0755.
// - Emits clean `.d.ts` declarations backed by `spec/contracts.ts` (verified on TS 5.0 floor and TS 7.0 current).
//
// Usage:
//   npm run build                  build dist/
//   node tools/build.ts --verify   build dist/ and verify sealed isolation + all exports

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, type Plugin } from "esbuild";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = resolve(ROOT, "dist");

const PACK_NAMES = ["qf", "otel", "macro", "futures"] as const;

function parseNamedTypeImports(src: string): {
  readonly contracts: Set<string>;
  readonly usesInternalTypes: boolean;
  readonly body: string;
} {
  const contracts = new Set<string>();
  let usesInternalTypes = false;
  const body = src.replace(
    /^import\s+type\s+\{([\s\S]*?)\}\s+from\s+["']([^"']+)["'];?\r?\n?/gm,
    (full, names: string, spec: string) => {
      if (spec === "../../spec/contracts.ts" || spec === "../../spec/contracts.js" || spec === "../contracts.js") {
        for (const raw of names.split(",")) {
          const item = raw.trim();
          if (item) contracts.add(item);
        }
        return "";
      }
      if (spec === "./_types.ts" || spec === "./_types.js") {
        usesInternalTypes = true;
        return "";
      }
      return full;
    },
  );
  return { contracts, usesInternalTypes, body };
}

/**
 * Emit self-contained `dist/packs/{qf,otel,macro,futures}.d.ts` directly from `src/packs/*.ts`
 * via `tsc --emitDeclarationOnly`, preserving all JSDoc comments, rewriting contracts imports
 * to `../contracts.js`, and inlining `src/packs/_types.ts` helpers with zero internal imports.
 */
function emitPackDeclarations(): void {
  mkdirSync(resolve(DIST, "packs"), { recursive: true });
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-pack-dts-"));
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
          resolve(ROOT, "src/packs/_types.ts"),
          ...PACK_NAMES.map((name) => resolve(ROOT, `src/packs/${name}.ts`)),
        ],
        { cwd: ROOT, encoding: "utf8", stdio: "pipe" },
      );
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string };
      throw new Error(`Failed to emit pack declarations via tsc:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
    }

    const rawInternal = readFileSync(join(tmpDir, "src/packs/_types.d.ts"), "utf8");
    const internalParsed = parseNamedTypeImports(rawInternal);
    const internalBody = internalParsed.body.trim().replace(/^export\s+type\s+/gm, "type ");

    for (const name of PACK_NAMES) {
      const raw = readFileSync(join(tmpDir, `src/packs/${name}.d.ts`), "utf8");
      const parsed = parseNamedTypeImports(raw);
      const mergedContracts = new Set(parsed.contracts);
      if (parsed.usesInternalTypes) {
        for (const item of internalParsed.contracts) mergedContracts.add(item);
      }

      const sortedContracts = [...mergedContracts].sort();
      const importHeader =
        sortedContracts.length > 0
          ? `import type {\n${sortedContracts.map((s) => `  ${s},`).join("\n")}\n} from "../contracts.js";\n`
          : "";

      const sections = [importHeader.trimEnd()];
      if (parsed.usesInternalTypes && internalBody.length > 0) {
        sections.push(internalBody);
      }
      const rewrittenBody = parsed.body
        .replace(/(from\s+["'])\.\.\/\.\.\/spec\/contracts\.ts(["'])/g, "$1../contracts.js$2")
        .trim();
      sections.push(rewrittenBody);

      const finalDts = `${sections.filter(Boolean).join("\n\n")}\n`;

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
  },
};

function emitDeclarations(): void {
  // 1. Copy authoritative contracts as dist/contracts.d.ts (verified on TS 5.0.4 and TS 7.0.2).
  const contractsSrc = readFileSync(resolve(ROOT, "spec/contracts.ts"), "utf8");
  writeFileSync(resolve(DIST, "contracts.d.ts"), contractsSrc);

  // 2. Core entry point: `chdf` (exports all contract types + core and folded runtime values).
  writeFileSync(
    resolve(DIST, "index.d.ts"),
    `import type * as C from "./contracts.js";
export type * from "./contracts.js";

export declare class ChdfError extends Error {
  readonly code: C.ErrorCode;
  readonly fix: string;
  readonly suggestion?: string;
  readonly cause?: unknown;
  constructor(code: C.ErrorCode, message: string, options?: { readonly suggestion?: string; readonly cause?: unknown });
}

export declare const t: C.TypeSpecs;
export declare const tableRef: typeof C.tableRef;
export declare const count: typeof C.count;
export declare const rowNumber: typeof C.rowNumber;
export declare const rank: typeof C.rank;
export declare const denseRank: typeof C.denseRank;
export declare const asc: typeof C.asc;
export declare const desc: typeof C.desc;
export declare const param: C.ParamBuilder;
export declare const canonicalize: typeof C.canonicalize;
export declare const planHash: typeof C.planHash;
export declare const loadPlan: typeof C.loadPlan;
export declare const catalog: typeof C.catalog;
export declare const lit: typeof C.lit;
export declare const ago: typeof C.ago;
export declare const when: typeof C.when;
export declare const dictGet: typeof C.dictGet;
export declare const law: typeof C.law;
export declare const rolesOf: typeof C.rolesOf;
export declare const expr: typeof C.expr;
export declare const where: typeof C.where;
export declare const sql: typeof C.sql;
export declare const connect: typeof C.connect;
export declare const fn: C.FnNamespace;
export declare const aggFn: C.AggFnNamespace;
export declare const build: C.Builders;
export declare const createModel: typeof C.createModel;
export declare const summarize: typeof C.summarize;
export declare const rollup: typeof C.rollup;
export declare const validateRequest: typeof C.validateRequest;
export declare const fromRequest: typeof C.fromRequest;
export declare const semanticOverlay: typeof C.semanticOverlay;
export declare const toLocal: typeof C.toLocal;
export declare const toSource: typeof C.toSource;
export declare const parseSource: typeof C.parseSource;
export declare const ts: typeof C.ts;
export declare const exact: typeof C.exact;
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

  // 4. `chdf/arrow`
  writeFileSync(
    resolve(DIST, "arrow.d.ts"),
    `import type { ResultColumn, ResultMeta, Table } from "./contracts.js";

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

export interface ArrowBatchDecoder {
  push(chunk: Uint8Array): readonly Table[];
  finish(): void;
}

export interface ArrowCodec {
  readonly decode: (bytes: Uint8Array, meta: ResultMeta, expected?: readonly ResultColumn[]) => Table;
  readonly encode: (table: Table) => Uint8Array;
  readonly checkFraming: (bytes: Uint8Array) => string | null;
  readonly supportsCompression?: (kind: "lz4" | "zstd") => boolean;
  readonly createBatchDecoder?: (meta: ResultMeta, expected?: readonly ResultColumn[]) => ArrowBatchDecoder;
}

export declare function walkArrowStream(bytes: Uint8Array): ArrowWalkResult;
export declare function checkArrowFraming(bytes: Uint8Array): string | null;
export declare function decodeArrowStream(bytes: Uint8Array, meta: ResultMeta, expected?: readonly ResultColumn[]): Table;
export declare function encodeArrowStream(table: Table): Uint8Array;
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
  EndpointTransportOptions,
  SealManifest,
  SealedCall,
  SealedClient,
  SealedClientOptions,
  SealedDirectEntry,
  SealedEntry,
  SealedGovernance,
  SealedRouteEntry,
  SealedViewEntry,
  Transport,
} from "./contracts.js";
export declare const verifyManifest: typeof C.verifyManifest;
export declare const bindSealedParams: typeof C.bindSealedParams;
export declare const createEndpointTransport: typeof C.createEndpointTransport;
export declare const createSealedClient: typeof C.createSealedClient;
`,
  );

  // 6. `chdf/seal`
  writeFileSync(
    resolve(DIST, "seal.d.ts"),
    `import type * as C from "./contracts.js";
export type {
  AnyFrame,
  Catalog,
  ParameterOptions,
  SealedGovernance,
  SealManifest,
  SealOptions,
  SealOutput,
  SealTarget,
  SealableQuery,
} from "./contracts.js";
export declare const seal: typeof C.seal;
export declare const pruneHashes: typeof C.pruneHashes;
`,
  );

  // 7. `chdf/packs/{qf,otel,macro,futures}` (auto-generated from src/packs/*.ts with JSDoc preserved)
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
  CatalogTypes,
  ConnectOptions,
  Connection,
  DynamicCatalog,
  Transport,
} from "./contracts.js";

export interface ChdbTransportOptions {
  readonly path?: string;
  readonly settings?: Readonly<Record<string, string>>;
  readonly chdbModule?: unknown;
}

export interface ChdbTransport extends Transport {
  exec(statement: string): Promise<void>;
  close(): Promise<void>;
}

export interface ConnectLocalOptions extends Omit<ConnectOptions, "url" | "transport" | "auth"> {
  readonly path?: string;
  readonly settings?: Readonly<Record<string, string>>;
  readonly chdbModule?: unknown;
}

export declare function createChdbTransport(options?: ChdbTransportOptions): ChdbTransport;
export declare function connectLocal<C extends CatalogTypes = DynamicCatalog>(options?: ConnectLocalOptions): Promise<Connection<C>>;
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
  Schema,
  SchemaOfSpec,
  SchemaSpec,
} from "./contracts.js";

export type SourceKind = "file" | "url" | "s3" | "sqlite" | "postgres" | "mysql" | "iceberg" | "deltaLake";

export interface SourceDescriptor {
  readonly kind: SourceKind;
  readonly sql: string;
  readonly displaySql: string;
  readonly format?: string;
  readonly compression?: string;
}

export interface OpenSourceOptions<Spec extends SchemaSpec | undefined = undefined> {
  readonly columns?: Spec;
  readonly signal?: AbortSignal;
}

export interface FileSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  readonly format?: string;
  readonly structure?: string;
  readonly compression?: string;
}

export interface UrlSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends FileSourceOptions<Spec> {
  readonly headers?: Readonly<Record<string, string>>;
}

export interface S3SourceOptions<Spec extends SchemaSpec | undefined = undefined> extends FileSourceOptions<Spec> {
  readonly namedCollection?: string;
  readonly url?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly nosign?: boolean;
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
  readonly namedCollection?: string;
  readonly url?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly format?: string;
}

export declare function detectFileFormat(pathOrUrl: string): { readonly format?: string; readonly compression?: string };
export declare function redactSourceSql(sqlText: string, secrets?: readonly (string | undefined)[]): string;
export declare function fileExpr(path: string, options?: FileSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function urlExpr(url: string, options?: UrlSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function s3Expr(options: S3SourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function sqliteExpr(path: string, table: string): SourceDescriptor;
export declare function postgresExpr(options: PostgresSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function mysqlExpr(options: MysqlSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function icebergExpr(options: LakeSourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export declare function deltaLakeExpr(options: LakeSourceOptions<SchemaSpec | undefined>): SourceDescriptor;

export declare function describeSource(conn: AnyConnection, source: SourceDescriptor, signal?: AbortSignal): Promise<readonly ResultColumn[]>;

export declare function openSource<S extends Schema = DynamicSchema>(conn: AnyConnection, source: SourceDescriptor, options?: OpenSourceOptions<undefined>): Promise<Frame<S>>;
export declare function openSource<Spec extends SchemaSpec>(conn: AnyConnection, source: SourceDescriptor, options: OpenSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function file<S extends Schema = DynamicSchema>(conn: AnyConnection, path: string, options?: FileSourceOptions<undefined>): Promise<Frame<S>>;
export declare function file<Spec extends SchemaSpec>(conn: AnyConnection, path: string, options: FileSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function url<S extends Schema = DynamicSchema>(conn: AnyConnection, targetUrl: string, options?: UrlSourceOptions<undefined>): Promise<Frame<S>>;
export declare function url<Spec extends SchemaSpec>(conn: AnyConnection, targetUrl: string, options: UrlSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function s3<S extends Schema = DynamicSchema>(conn: AnyConnection, options: S3SourceOptions<undefined>): Promise<Frame<S>>;
export declare function s3<Spec extends SchemaSpec>(conn: AnyConnection, options: S3SourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function sqlite<S extends Schema = DynamicSchema>(conn: AnyConnection, path: string, table: string, options?: SqliteSourceOptions<undefined>): Promise<Frame<S>>;
export declare function sqlite<Spec extends SchemaSpec>(conn: AnyConnection, path: string, table: string, options: SqliteSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function postgres<S extends Schema = DynamicSchema>(conn: AnyConnection, options: PostgresSourceOptions<undefined>): Promise<Frame<S>>;
export declare function postgres<Spec extends SchemaSpec>(conn: AnyConnection, options: PostgresSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function mysql<S extends Schema = DynamicSchema>(conn: AnyConnection, options: MysqlSourceOptions<undefined>): Promise<Frame<S>>;
export declare function mysql<Spec extends SchemaSpec>(conn: AnyConnection, options: MysqlSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function iceberg<S extends Schema = DynamicSchema>(conn: AnyConnection, options: LakeSourceOptions<undefined>): Promise<Frame<S>>;
export declare function iceberg<Spec extends SchemaSpec>(conn: AnyConnection, options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function deltaLake<S extends Schema = DynamicSchema>(conn: AnyConnection, options: LakeSourceOptions<undefined>): Promise<Frame<S>>;
export declare function deltaLake<Spec extends SchemaSpec>(conn: AnyConnection, options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;

export declare function snapshotFromSource(
  conn: AnyConnection,
  source: SourceDescriptor,
  options: { readonly database?: string; readonly table: string; readonly pulledAt?: string; readonly signal?: AbortSignal },
): Promise<CatalogSnapshot>;
`,
  );

  // 12. `chdf/io`
  writeFileSync(
    resolve(DIST, "io.d.ts"),
    `import type { DynamicSchema, Schema, SchemaOfSpec, SchemaSpec, Table } from "./contracts.js";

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

export interface DelimitedWriteOptions {
  readonly delimiter?: string;
  readonly header?: boolean;
  readonly nullText?: string;
  readonly lineEnding?: "\\n" | "\\r\\n";
}

export interface JsonWriteOptions {
  readonly pretty?: boolean | number;
  readonly bigintAsString?: "unsafe" | "always";
}

export declare function fromArrow<S extends Schema = DynamicSchema>(bytes: Uint8Array | ArrayBuffer): Table<S>;

export declare function fromRows<Spec extends SchemaSpec>(
  rows: readonly Record<string, unknown>[],
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromRows<S extends Schema = DynamicSchema>(
  rows: readonly Record<string, unknown>[],
  options?: RowsReadOptions<undefined>,
): Table<S>;

export declare function fromCsv<Spec extends SchemaSpec>(
  text: string,
  options: DelimitedReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromCsv<S extends Schema = DynamicSchema>(
  text: string,
  options?: DelimitedReadOptions<undefined>,
): Table<S>;

export declare function fromTsv<Spec extends SchemaSpec>(
  text: string,
  options: DelimitedReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromTsv<S extends Schema = DynamicSchema>(
  text: string,
  options?: DelimitedReadOptions<undefined>,
): Table<S>;

export declare function fromJson<Spec extends SchemaSpec>(
  input: string | readonly Record<string, unknown>[],
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export declare function fromJson<S extends Schema = DynamicSchema>(
  input: string | readonly Record<string, unknown>[],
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

export declare function toCsv(table: Table<Schema>, options?: DelimitedWriteOptions): string;
export declare function toTsv(table: Table<Schema>, options?: DelimitedWriteOptions): string;
export declare function toJson(table: Table<Schema>, options?: JsonWriteOptions): string;
export declare function toNdjson(table: Table<Schema>, options?: Omit<JsonWriteOptions, "pretty">): string;
`,
  );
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
] as const;

export async function buildDist(): Promise<{
  readonly files: readonly string[];
  readonly sealedCompilerFree: boolean;
  readonly sealedArrowFree: boolean;
}> {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });

  // 1. Shared ESM build (`splitting: true` shares singletons like ChdfError & codec registry).
  const shared = await build({
    entryPoints: {
      index: resolve(ROOT, "src/index.ts"),
      guide: resolve(ROOT, "src/guide.ts"),
      arrow: resolve(ROOT, "src/arrow.ts"),
      sealed: resolve(ROOT, "src/sealed.ts"),
      seal: resolve(ROOT, "src/seal.ts"),
      "packs/qf": resolve(ROOT, "src/packs/qf.ts"),
      "packs/otel": resolve(ROOT, "src/packs/otel.ts"),
      "packs/macro": resolve(ROOT, "src/packs/macro.ts"),
      "packs/futures": resolve(ROOT, "src/packs/futures.ts"),
      chdb: resolve(ROOT, "src/chdb.ts"),
      sources: resolve(ROOT, "src/sources.ts"),
      io: resolve(ROOT, "src/io.ts"),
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
    plugins: [preserveArrowSideEffectPlugin],
    sourcemap: true,
    metafile: true,
    logLevel: "warning",
  });

  // 2. Executable Node CLI (`chdf` bin).
  await build({
    entryPoints: [resolve(ROOT, "src/cli.ts")],
    outfile: resolve(DIST, "cli.js"),
    bundle: true,
    format: "esm",
    target: "node22",
    platform: "node",
    external: ["node:*", "chdb"],
    sourcemap: true,
    logLevel: "warning",
  });
  chmodSync(resolve(DIST, "cli.js"), 0o755);

  // 3. TypeScript Language Service Plugin (`@chdf/chdf/ts-plugin`, both ESM and CJS for tsserver).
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

  // 4. Declarations (`dist/*.d.ts`).
  emitDeclarations();

  // Verify `dist/sealed.js` and its transitive chunk imports contain zero compiler modules AND zero Arrow/Flechette modules.
  const outputs = shared.metafile.outputs;
  const visited = new Set<string>();
  const queue = ["dist/sealed.js"];
  let sealedCompilerFree = true;
  let sealedArrowFree = true;
  const badCompiler: string[] = [];
  const badArrow: string[] = [];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const meta = outputs[cur];
    if (!meta) continue;
    for (const inp of Object.keys(meta.inputs)) {
      if (SEALED_FORBIDDEN_COMPILER.some((mod) => inp.endsWith(mod))) {
        sealedCompilerFree = false;
        badCompiler.push(inp);
      }
      if (inp.endsWith("src/arrow.ts") || /flechette/i.test(inp)) {
        sealedArrowFree = false;
        badArrow.push(inp);
      }
    }
    for (const imp of meta.imports) {
      if (imp.kind === "import-statement") {
        if (imp.external) {
          if (imp.path === "./arrow.js" || /arrow|flechette/i.test(imp.path)) {
            sealedArrowFree = false;
            badArrow.push(imp.path);
          }
        } else {
          queue.push(imp.path);
        }
      }
    }
  }
  if (!sealedCompilerFree) {
    throw new Error(`dist/sealed.js pulled in compiler modules: ${badCompiler.join(", ")}`);
  }
  if (!sealedArrowFree) {
    throw new Error(`dist/sealed.js pulled in Arrow/Flechette modules: ${badArrow.join(", ")}`);
  }

  return { files: Object.keys(outputs), sealedCompilerFree, sealedArrowFree };
}

if (import.meta.main) {
  const t0 = performance.now();
  const res = await buildDist();
  const ms = Math.round(performance.now() - t0);
  console.log(
    `Built dist/ in ${ms} ms (${res.files.length} shared outputs + cli + declarations; sealed compiler-free: ${res.sealedCompilerFree}, arrow-free: ${res.sealedArrowFree}).`,
  );
}
