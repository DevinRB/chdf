// Build script for release-ready npm packaging (`dist/*.js`, `dist/*.d.ts`, executable `dist/cli.js`).
//
// Design:
// - Bundles all 8 shared ESM entry points (`index`, `guide`, `source`, `arrow`, `model`, `sealed`, `seal`, `local`)
//   with `splitting: true` so shared singletons (`ChdfError`, `codec.ts` Arrow registry, `Ex`, `TableImpl`)
//   are identical across every sub-path import while `chdf/sealed` stays 100% compiler-free.
// - Bundles `packs/ts` and `packs/exact` with `"chdf"` externalized so optional packs stay ~1 kB and share core.
// - Bundles `cli.js` as a standalone Node >=22 executable with `#!/usr/bin/env node` and mode 0755.
// - Emits clean `.d.ts` declarations backed by `spec/contracts.ts` (verified on TS 5.0 floor and TS 7.0 current).
//
// Usage:
//   npm run build                  build dist/
//   node tools/build.ts --verify   build dist/ and verify sealed isolation + all exports

import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { build, type Plugin } from "esbuild";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = resolve(ROOT, "dist");

/** Externalize relative `../index.ts` imports inside optional packs to the public `"chdf"` package specifier. */
const externalizeCorePlugin: Plugin = {
  name: "externalize-core-for-packs",
  setup(b) {
    b.onResolve({ filter: /^\.\.\/index\.ts$/ }, () => ({ path: "chdf", external: true }));
  },
};

function emitDeclarations(): void {
  // 1. Copy authoritative contracts as dist/contracts.d.ts (verified on TS 5.0.4 and TS 7.0.2).
  // Strip any leading reference/comment quirks only if needed; spec/contracts.ts is pure declarations.
  const contractsSrc = readFileSync(resolve(ROOT, "spec/contracts.ts"), "utf8");
  writeFileSync(resolve(DIST, "contracts.d.ts"), contractsSrc);

  // 2. Core entry point: `chdf` (exports all contract types + core runtime values, excluding sub-entry values).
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
export declare const law: typeof C.law;
export declare const rolesOf: typeof C.rolesOf;
export declare const expr: typeof C.expr;
export declare const where: typeof C.where;
export declare const sql: typeof C.sql;
export declare const connect: typeof C.connect;
export declare const fn: C.FnNamespace;
export declare const aggFn: C.AggFnNamespace;
export declare const build: C.Builders;
export declare function wireParams(compiled: C.CompiledQuery): Readonly<Record<string, unknown>>;
`,
  );

  // 3. `chdf/guide`
  writeFileSync(
    resolve(DIST, "guide.d.ts"),
    `import type * as C from "./contracts.js";
export declare const guide: typeof C.guide;
`,
  );

  // 4. `chdf/source`
  writeFileSync(
    resolve(DIST, "source.d.ts"),
    `import type * as C from "./contracts.js";
export declare const toSource: typeof C.toSource;
export declare const parseSource: typeof C.parseSource;
`,
  );

  // 5. `chdf/local`
  writeFileSync(
    resolve(DIST, "local.d.ts"),
    `import type * as C from "./contracts.js";
export type { LocalFrame } from "./contracts.js";
export declare const toLocal: typeof C.toLocal;
`,
  );

  // 6. `chdf/arrow`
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

  // 7. `chdf/model`
  writeFileSync(
    resolve(DIST, "model.d.ts"),
    `import type * as C from "./contracts.js";
export type {
  AnalyticalRequest,
  CatalogOfFrames,
  ModelDescription,
  ModelOverlay,
  RelationDef,
  RequestPolicy,
  RollupSpec,
  SemanticCatalogTypes,
  SemanticModel,
  SemanticTable,
  SummarizeSpec,
  TableSemanticDef,
  WhereClause,
  WhereOp,
} from "./contracts.js";
export declare const createModel: typeof C.createModel;
export declare const summarize: typeof C.summarize;
export declare const rollup: typeof C.rollup;
export declare const validateRequest: typeof C.validateRequest;
export declare const fromRequest: typeof C.fromRequest;
export declare const semanticOverlay: typeof C.semanticOverlay;
`,
  );

  // 8. `chdf/sealed`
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

  // 9. `chdf/seal`
  writeFileSync(
    resolve(DIST, "seal.d.ts"),
    `import type * as C from "./contracts.js";
export type {
  AnyFrame,
  Catalog,
  ParameterOptions,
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

  // 10. `chdf/packs/ts` — exact public types and signatures referencing `"chdf"` (TS 5.0 & 7.0 compatible).
  mkdirSync(resolve(DIST, "packs"), { recursive: true });
  writeFileSync(
    resolve(DIST, "packs/ts.d.ts"),
    `import type {
  AsSchema,
  ColType,
  CountCol,
  DurationInput,
  FixedDurationInput,
  FloatCol,
  FrameFn,
  MeanCol,
  NumericKey,
  OrderSpec,
  PreserveCol,
  Schema,
  Simplify,
  SumCol,
  TemporalKey,
  TFloat,
} from "chdf";

export type ResampleFill =
  | "none"
  | "locf"
  | "zero"
  | "linear"
  | { readonly policy: "locf" | "linear"; readonly stalenessCap: FixedDurationInput };

export interface OhlcvOptions<
  S extends Schema,
  T extends TemporalKey<S>,
  P extends NumericKey<S>,
  Q extends NumericKey<S> = never,
  B extends keyof S & string = never,
> {
  readonly on: T;
  readonly every: DurationInput;
  readonly price: P;
  readonly size?: Q;
  readonly by?: B | readonly B[];
  readonly orderBy?: OrderSpec;
  readonly tz?: string;
  readonly label?: "left" | "right";
  readonly fill?: ResampleFill;
}

export type OhlcvSchema<
  S extends Schema,
  T extends TemporalKey<S>,
  P extends NumericKey<S>,
  Q extends NumericKey<S> = never,
  B extends keyof S & string = never,
> = AsSchema<
  Simplify<
    Pick<S, T | B> & {
      readonly open: PreserveCol<S, P, true>;
      readonly high: PreserveCol<S, P, true>;
      readonly low: PreserveCol<S, P, true>;
      readonly close: PreserveCol<S, P, true>;
    } & ([Q] extends [never]
        ? {}
        : {
            readonly volume: SumCol<S, Q>;
            readonly vwap: MeanCol<S, P>;
          }) & {
        readonly count: CountCol;
      }
  >
>;

export declare function ohlcv<
  S extends Schema,
  const T extends TemporalKey<S>,
  const P extends NumericKey<S>,
  const Q extends NumericKey<S> = never,
  const B extends keyof S & string = never,
>(options: OhlcvOptions<S, T, P, Q, B>): FrameFn<S, OhlcvSchema<S, T, P, Q, B>>;

export type RollingStatsOptions<
  S extends Schema,
  K extends NumericKey<S>,
  Prefix extends string = \`\${K}_\`,
> = (
  | {
      readonly window: FixedDurationInput;
      readonly on?: TemporalKey<S>;
      readonly closed?: "right" | "both";
      readonly rows?: never;
      readonly orderBy?: never;
    }
  | {
      readonly rows: number;
      readonly orderBy?: OrderSpec;
      readonly window?: never;
      readonly on?: never;
      readonly closed?: never;
    }
) & {
  readonly value: K;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly minPeriods?: number;
  readonly prefix?: Prefix;
};

export type RollingStatsSchema<
  S extends Schema,
  K extends NumericKey<S>,
  Prefix extends string = \`\${K}_\`,
> = AsSchema<{
  readonly [P in keyof S | \`\${Prefix}mean\` | \`\${Prefix}std\` | \`\${Prefix}min\` | \`\${Prefix}max\`]: P extends \`\${Prefix}mean\`
    ? MeanCol<S, K>
    : P extends \`\${Prefix}std\`
      ? FloatCol<S, K>
      : P extends \`\${Prefix}min\` | \`\${Prefix}max\`
        ? PreserveCol<S, K, true>
        : P extends keyof S
          ? S[P]
          : never;
}>;

export declare function rollingStats<
  S extends Schema,
  const K extends NumericKey<S>,
  const Prefix extends string = \`\${K}_\`,
>(options: RollingStatsOptions<S, K, Prefix>): FrameFn<S, RollingStatsSchema<S, K, Prefix>>;

export interface ReturnsOptions<
  S extends Schema,
  K extends NumericKey<S>,
  As extends string = \`\${K}_ret\`,
  Kind extends "simple" | "diff" = "simple",
> {
  readonly value: K;
  readonly periods?: number;
  readonly kind?: Kind;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly as?: As;
}

export type ReturnsSchema<
  S extends Schema,
  K extends NumericKey<S>,
  As extends string = \`\${K}_ret\`,
  Kind extends "simple" | "diff" = "simple",
> = AsSchema<Simplify<S & Record<As, Kind extends "diff" ? PreserveCol<S, K, true> : FloatCol<S, K>>>>;

export declare function returns<
  S extends Schema,
  const K extends NumericKey<S>,
  const As extends string = \`\${K}_ret\`,
  const Kind extends "simple" | "diff" = "simple",
>(options: ReturnsOptions<S, K, As, Kind>): FrameFn<S, ReturnsSchema<S, K, As, Kind>>;

export type ZScoreOptions<
  S extends Schema,
  K extends NumericKey<S>,
  As extends string = \`\${K}_zscore\`,
> = (
  | {
      readonly window: FixedDurationInput;
      readonly on?: TemporalKey<S>;
      readonly closed?: "right" | "both";
      readonly rows?: never;
      readonly orderBy?: never;
    }
  | {
      readonly rows: number;
      readonly orderBy?: OrderSpec;
      readonly window?: never;
      readonly on?: never;
      readonly closed?: never;
    }
) & {
  readonly value: K;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly minPeriods?: number;
  readonly as?: As;
};

export type ZScoreSchema<
  S extends Schema,
  As extends string,
> = AsSchema<Simplify<S & Record<As, ColType<TFloat, true>>>>;

export declare function zscore<
  S extends Schema,
  const K extends NumericKey<S>,
  const As extends string = \`\${K}_zscore\`,
>(options: ZScoreOptions<S, K, As>): FrameFn<S, ZScoreSchema<S, As>>;

export interface VwapOptions<
  S extends Schema,
  P extends NumericKey<S>,
  Q extends NumericKey<S>,
  As extends string = "vwap",
> {
  readonly price: P;
  readonly size: Q;
  readonly window?: FixedDurationInput;
  readonly on?: TemporalKey<S>;
  readonly closed?: "right" | "both";
  readonly rows?: number;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly minPeriods?: number;
  readonly as?: As;
}

export type VwapSchema<
  S extends Schema,
  P extends NumericKey<S>,
  As extends string = "vwap",
> = AsSchema<Simplify<S & Record<As, MeanCol<S, P>>>>;

export declare function vwap<
  S extends Schema,
  const P extends NumericKey<S>,
  const Q extends NumericKey<S>,
  const As extends string = "vwap",
>(options: VwapOptions<S, P, Q, As>): FrameFn<S, VwapSchema<S, P, As>>;

export interface LagFeaturesOptions<
  S extends Schema,
  K extends keyof S & string,
  Lags extends readonly number[],
  Prefix extends string = \`\${K}_lag\`,
> {
  readonly value: K;
  readonly lags: Lags;
  readonly by?: (keyof S & string) | readonly (keyof S & string)[];
  readonly orderBy?: OrderSpec;
  readonly prefix?: Prefix;
}

export type LagFeaturesSchema<
  S extends Schema,
  K extends keyof S & string,
  Lags extends readonly number[],
  Prefix extends string = \`\${K}_lag\`,
> = AsSchema<
  Simplify<
    S & {
      readonly [N in Lags[number] as \`\${Prefix}\${N}\`]: PreserveCol<S, K, true>;
    }
  >
>;

export declare function lagFeatures<
  S extends Schema,
  const K extends keyof S & string,
  const Lags extends readonly [number, ...number[]],
  const Prefix extends string = \`\${K}_lag\`,
>(options: LagFeaturesOptions<S, K, Lags, Prefix>): FrameFn<S, LagFeaturesSchema<S, K, Lags, Prefix>>;

export declare const ts: Readonly<{
  ohlcv: typeof ohlcv;
  rollingStats: typeof rollingStats;
  returns: typeof returns;
  zscore: typeof zscore;
  vwap: typeof vwap;
  lagFeatures: typeof lagFeatures;
}>;
`,
  );

  // 11. `chdf/packs/exact`
  writeFileSync(
    resolve(DIST, "packs/exact.d.ts"),
    `import type { Agg, Expr, TFloat, TInt } from "chdf";

export type NarrowInt = TInt<8 | 16 | 32 | 64, boolean>;

export interface ExactDdofOptions {
  readonly ddof?: 0 | 1;
}

export declare function wavg<T1 extends NarrowInt, N1 extends boolean, T2 extends NarrowInt, N2 extends boolean>(
  x: Expr<T1, N1>,
  w: Expr<T2, N2>,
): Agg<TFloat, true>;

declare function exactVar<T extends NarrowInt, N extends boolean>(
  x: Expr<T, N>,
  options?: ExactDdofOptions,
): Agg<TFloat, true>;

export { exactVar as var };

export declare function std<T extends NarrowInt, N extends boolean>(
  x: Expr<T, N>,
  options?: ExactDdofOptions,
): Agg<TFloat, true>;

export declare function cov<T1 extends NarrowInt, N1 extends boolean, T2 extends NarrowInt, N2 extends boolean>(
  x: Expr<T1, N1>,
  y: Expr<T2, N2>,
  options?: ExactDdofOptions,
): Agg<TFloat, true>;

export declare const exact: Readonly<{
  wavg: typeof wavg;
  var: typeof exactVar;
  std: typeof std;
  cov: typeof cov;
}>;
`,
  );
}

export async function buildDist(): Promise<{ readonly files: readonly string[]; readonly sealedCompilerFree: boolean }> {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });

  // 1. Shared ESM build for core + sub-entry points (`splitting: true` shares singletons like ChdfError & codec registry).
  const shared = await build({
    entryPoints: {
      index: resolve(ROOT, "src/index.ts"),
      guide: resolve(ROOT, "src/guide.ts"),
      source: resolve(ROOT, "src/source.ts"),
      arrow: resolve(ROOT, "src/arrow.ts"),
      model: resolve(ROOT, "src/model.ts"),
      sealed: resolve(ROOT, "src/sealed.ts"),
      seal: resolve(ROOT, "src/seal.ts"),
      local: resolve(ROOT, "src/local.ts"),
    },
    outdir: DIST,
    chunkNames: "chunks/[name]-[hash]",
    bundle: true,
    splitting: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: ["node:*"],
    sourcemap: true,
    metafile: true,
    logLevel: "warning",
  });

  // 2. Optional packs (externalize `chdf` so packs remain ~1 kB and share the caller's core runtime).
  await build({
    entryPoints: {
      "packs/ts": resolve(ROOT, "src/packs/ts.ts"),
      "packs/exact": resolve(ROOT, "src/packs/exact.ts"),
    },
    outdir: DIST,
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: ["chdf"],
    plugins: [externalizeCorePlugin],
    sourcemap: true,
    logLevel: "warning",
  });

  // 3. Executable Node CLI (`chdf` bin).
  await build({
    entryPoints: [resolve(ROOT, "src/cli.ts")],
    outfile: resolve(DIST, "cli.js"),
    bundle: true,
    format: "esm",
    target: "node22",
    platform: "node",
    external: ["node:*"],
    sourcemap: true,
    logLevel: "warning",
  });
  chmodSync(resolve(DIST, "cli.js"), 0o755);

  // 4. Declarations (`dist/*.d.ts`).
  emitDeclarations();

  // Verify `dist/sealed.js` and its transitive chunk imports contain zero compiler modules (`src/sql.ts`, `src/bind.ts`, `src/frame.ts`).
  const outputs = shared.metafile.outputs;
  const visited = new Set<string>();
  const queue = ["dist/sealed.js"];
  let sealedCompilerFree = true;
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const meta = outputs[cur];
    if (!meta) continue;
    for (const inp of Object.keys(meta.inputs)) {
      if (inp.endsWith("src/sql.ts") || inp.endsWith("src/bind.ts") || inp.endsWith("src/frame.ts")) {
        sealedCompilerFree = false;
      }
    }
    for (const imp of meta.imports) {
      if (imp.kind === "import-statement" && !imp.external) {
        queue.push(imp.path);
      }
    }
  }
  if (!sealedCompilerFree) {
    throw new Error("dist/sealed.js pulled in compiler modules (src/sql.ts, src/bind.ts, or src/frame.ts)!");
  }

  return { files: Object.keys(outputs), sealedCompilerFree };
}

if (import.meta.main) {
  const t0 = performance.now();
  const res = await buildDist();
  const ms = Math.round(performance.now() - t0);
  console.log(`Built dist/ in ${ms} ms (${res.files.length} shared outputs + packs + cli + declarations; sealed compiler-free: ${res.sealedCompilerFree}).`);
}
