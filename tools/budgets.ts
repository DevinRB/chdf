// Budget gates: measures bundle sizes and type-check cost against BUDGETS.md
// (spec §3.2, §4.6; decisions 0010, 0022). BUDGETS.md is the single source of
// truth for all pinned numbers and ceilings.
//
//   npm run budgets            measure and report every budget
//   npm run budgets -- --pin   update measured rows in BUDGETS.md
//
// Called by tools/gates.ts for the `size` and `type cost` gates. Which
// TypeScript compilers `type cost` checks depends on which rows exist in BUDGETS.md.
//
// Both metrics are deterministic across machines: minified gzip bytes and tsc
// type-instantiation counts on a fixed program. Wall-clock seconds are only
// checked against generous ceilings to avoid CI runner flakiness.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { gzipSync } from "node:zlib";
import { build, type Metafile, type Plugin } from "esbuild";
import { hintUnions, wideCatalog, wideTable } from "./widecatalog.ts";

// ---------------------------------------------------------------------------
// BUDGETS.md
// ---------------------------------------------------------------------------

export interface Budget {
  /** Budget ID from the first table column (e.g. `core.gzip`). */
  readonly id: string;
  /** Pinned value or ceiling from the second column. */
  readonly pinned: number;
  /**
   * Allowed fractional margin around `pinned` (fails outside `pinned × (1 ± margin)`),
   * or `"ceiling"` (fails only above `pinned`).
   */
  readonly margin: number | "ceiling";
}

const ROW = /^\| `([a-z0-9.]+)` \| ([\d ]+(?:\.\d+)?) ?([A-Za-z]*) \| (ceiling|\d+(?:\.\d+)? %) \|/;

/** Parses table rows outside fenced code blocks (so code examples are ignored). */
function rows(markdown: string): { readonly line: string; readonly match: RegExpExecArray | null }[] {
  let fenced = false;
  return markdown.split("\n").map((line) => {
    if (line.startsWith("```")) fenced = !fenced;
    return { line, match: fenced ? null : ROW.exec(line) };
  });
}

/** Parses every budget row from BUDGETS.md. */
export function parseBudgets(markdown: string): Budget[] {
  const budgets: Budget[] = [];
  for (const { match } of rows(markdown)) {
    if (!match) continue;
    const [, id, number, , margin] = match as unknown as [string, string, string, string, string];
    budgets.push({ id, pinned: Number(number.replaceAll(" ", "")), margin: margin === "ceiling" ? "ceiling" : Number(margin.replace(" %", "")) / 100 });
  }
  return budgets;
}

const group = (n: number): string => (Number.isInteger(n) ? String(n).replace(/\B(?=(\d{3})+$)/g, " ") : String(n));

/** Rewrites measured rows in BUDGETS.md with new values; leaves ceilings unchanged. */
export function pin(markdown: string, measured: Readonly<Record<string, number>>): string {
  return rows(markdown)
    .map(({ line, match }) => {
      if (!match || match[4] === "ceiling") return line;
      const [, id, , unit] = match as unknown as [string, string, string, string];
      const value = measured[id];
      return value === undefined ? line : line.replace(ROW, `| \`${id}\` | ${group(value)}${unit ? ` ${unit}` : ""} | ${match[4]} |`);
    })
    .join("\n");
}

export interface Verdict {
  readonly ok: boolean;
  /** Formatted table lines for `npm run budgets`. */
  readonly lines: readonly string[];
  /** Actionable failure messages; empty when `ok` is true. */
  readonly problems: readonly string[];
}

/**
 * Compares measured values against BUDGETS.md entries (pure function for unit testing).
 *
 * A pinned row fails both above its margin (regression) and below it (stale pin
 * that would mask future regressions). Missing measurements and unbudgeted
 * measurements also fail so BUDGETS.md and the gates stay in sync.
 */
export function verdict(budgets: readonly Budget[], measured: Readonly<Record<string, number>>): Verdict {
  const lines: string[] = [];
  const problems: string[] = [];
  const stated = new Set<string>();
  for (const { id, pinned, margin } of budgets) {
    if (stated.has(id)) problems.push(`${id}: listed twice in BUDGETS.md.`);
    stated.add(id);
    const now = measured[id];
    if (now === undefined) {
      problems.push(`${id}: listed in BUDGETS.md but not measured by any gate.`);
      continue;
    }
    if (margin === "ceiling") {
      lines.push(`${id.padEnd(30)} ${group(now).padStart(9)}   ceiling ${group(pinned)}`);
      if (now > pinned) problems.push(`${id}: ${group(now)} exceeds ceiling ${group(pinned)} in BUDGETS.md. Ceilings require a decision record, not --pin.`);
      continue;
    }
    const high = pinned * (1 + margin);
    const low = pinned * (1 - margin);
    const drift = pinned === 0 ? 0 : ((now - pinned) / pinned) * 100;
    lines.push(`${id.padEnd(30)} ${group(now).padStart(9)}   pinned ${group(pinned)} ±${margin * 100}% (${drift >= 0 ? "+" : ""}${drift.toFixed(1)}%)`);
    if (now > high) {
      problems.push(`${id}: ${group(now)} is ${drift.toFixed(1)}% over pinned ${group(pinned)} in BUDGETS.md (margin ${margin * 100}%). If this increase is intentional, run \`npm run budgets -- --pin\` and explain why in the PR; otherwise reduce it.`);
    } else if (now < low) {
      problems.push(`${id}: ${group(now)} is ${(-drift).toFixed(1)}% under pinned ${group(pinned)} in BUDGETS.md (margin ${margin * 100}%). Run \`npm run budgets -- --pin\` to lock in the smaller size.`);
    }
  }
  for (const id of Object.keys(measured)) if (!stated.has(id)) problems.push(`${id}: measured by a gate but missing from BUDGETS.md.`);
  return { ok: problems.length === 0, lines, problems };
}

// ---------------------------------------------------------------------------
// Size
// ---------------------------------------------------------------------------

/** Published browser/isomorphic entry points mapped to their source files (spec §3.2; package.json `exports`, decision 0097). */
export const ENTRY_POINTS = {
  core: "src/index.ts",
  guide: "src/guide.ts",
  arrow: "src/arrow.ts",
  sealed: "src/sealed.ts",
  "packs.qf": "src/packs/qf.ts",
  "packs.macro": "src/packs/macro.ts",
  "packs.futures": "src/packs/futures.ts",
  "packs.otel": "src/packs/otel.ts",
  "packs.analytics": "src/packs/analytics.ts",
  "packs.genai": "src/packs/genai.ts",
  "packs.ops": "src/packs/ops.ts",
} as const;
export type EntryPoint = keyof typeof ENTRY_POINTS;

const WK_GEOJSON_STUB = [
  "const unsupported = () => {",
  '  throw new Error("GeoArrow (@uwdata/wk-geojson) is not supported in chdf builds.");',
  "};",
  "export const wkbToGeoJSON = unsupported;",
  "export const wktToGeoJSON = unsupported;",
  "export const geoJSONToWKB = unsupported;",
  "export const geoJSONToWKT = unsupported;",
  "",
].join("\n");

/**
 * Replaces `@uwdata/wk-geojson` with a minimal throwing stub when bundling.
 * `src/arrow.ts` never sets Flechette's `useGeoJSON` option, so WKB/WKT GeoArrow decoders
 * are unreachable; stubbing drops ~1.7 kB gzip from `chdf` core and `chdf/arrow` (issue #455).
 */
export const wkGeoJsonStubPlugin: Plugin = {
  name: "chdf-wk-geojson-stub",
  setup(b) {
    b.onResolve({ filter: /^@uwdata\/wk-geojson(?:\/.*)?$/ }, (args) => ({
      path: args.path,
      namespace: "chdf-wk-geojson-stub",
    }));
    b.onLoad({ filter: /.*/, namespace: "chdf-wk-geojson-stub" }, () => ({
      contents: WK_GEOJSON_STUB,
      loader: "js",
    }));
  },
};

/**
 * Trims unused normative metadata when bundling `@chdf/chdf/guide` (`src/guide.ts`) and
 * `@chdf/chdf/guide/packs` (`src/guide-packs.ts`):
 * - Drops `types.binary` / `types.unary` promotion tables from `spec/data/types.json` (#414).
 * - Drops unused provenance metadata (`source`, `reviewed`, and `verbs[*].staging`) from
 *   `spec/data/{docs,errors,functions,pack-docs,rules,signatures,verbs}.json` while keeping
 *   all normative files intact on disk.
 */
export const guideTypesTrimPlugin: Plugin = {
  name: "trim-guide-types-json",
  setup(b) {
    b.onLoad({ filter: /spec[/\\]data[/\\]types\.json$/ }, (args) => {
      const raw = JSON.parse(readFileSync(args.path, "utf8")) as { readonly types: unknown; readonly operators: unknown };
      return { contents: JSON.stringify({ types: raw.types, operators: raw.operators }), loader: "json" };
    });
    b.onLoad({ filter: /spec[/\\]data[/\\](?:docs|errors|functions|pack-docs|rules|signatures|verbs)\.json$/ }, (args) => {
      const raw = JSON.parse(readFileSync(args.path, "utf8")) as Record<string, unknown>;
      const trimmed: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k === "source" || k === "reviewed") continue;
        if (k === "verbs" && Array.isArray(v)) {
          trimmed[k] = v.map((entry) => {
            if (!entry || typeof entry !== "object") return entry;
            const { staging: _staging, ...rest } = entry as Record<string, unknown>;
            return rest;
          });
        } else {
          trimmed[k] = v;
        }
      }
      return { contents: JSON.stringify(trimmed), loader: "json" };
    });
  },
};

/** Bundles a single entry point as a minified ESM module. */
export async function bundleEntry(entry: EntryPoint): Promise<{ readonly code: Uint8Array; readonly metafile: Metafile }> {
  const bundle = await build({
    entryPoints: [ENTRY_POINTS[entry]],
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    plugins: entry === "guide" ? [wkGeoJsonStubPlugin, guideTypesTrimPlugin] : [wkGeoJsonStubPlugin],
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  return { code: bundle.outputFiles[0]!.contents, metafile: bundle.metafile };
}

/** Bundles a single named export (`sharpe`) from `packs/qf` to guard pack tree-shaking (`@__PURE__`, issue #455). */
export async function bundlePackSingle(): Promise<{ readonly code: Uint8Array; readonly metafile: Metafile }> {
  const bundle = await build({
    stdin: { contents: 'export { sharpe } from "./src/packs/qf.ts";\n', resolveDir: process.cwd(), loader: "ts" },
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    plugins: [wkGeoJsonStubPlugin],
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  return { code: bundle.outputFiles[0]!.contents, metafile: bundle.metafile };
}

/** Bundles a realistic tree-shaken app import (`tableRef`, `connect`, `t`, `fn`, `aggFn`, `count`) from `chdf` core (decisions 0145, 0234). */
export async function bundleCoreTypical(): Promise<{ readonly code: Uint8Array; readonly metafile: Metafile }> {
  const bundle = await build({
    stdin: { contents: 'export { tableRef, connect, t, fn, aggFn, count } from "./src/index.ts";\n', resolveDir: process.cwd(), loader: "ts" },
    bundle: true,
    minify: true,
    splitting: true,
    outdir: "out",
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    plugins: [wkGeoJsonStubPlugin],
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const byPath = new Map(bundle.outputFiles.map((file) => [relative(process.cwd(), file.path).replaceAll("\\", "/"), file.contents]));
  const entry = Object.entries(bundle.metafile.outputs).find(([, meta]) => meta.entryPoint)?.[0];
  if (!entry) throw new Error("bundleCoreTypical: missing entry output in esbuild metafile.");
  const visited = new Set<string>();
  const queue = [entry];
  const staticChunks: Uint8Array[] = [];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const bytes = byPath.get(cur);
    if (bytes) staticChunks.push(bytes);
    for (const imp of bundle.metafile.outputs[cur]?.imports ?? []) {
      if (imp.kind === "import-statement" && !imp.external) queue.push(imp.path);
    }
  }
  const totalLen = staticChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const code = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of staticChunks) {
    code.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { code, metafile: bundle.metafile };
}

/** Bundles the core `chdf` entry point. */
export const bundleCore = (): ReturnType<typeof bundleEntry> => bundleEntry("core");

/** Returns gzipped byte length at default zlib compression level. */
export const gzipBytes = (code: Uint8Array): number => gzipSync(code).length;

/** Measures gzip bytes for every entry point plus `core.typical.gzip`, `core.gzip.max`, `guide.gzip.max`, `packs.qf.single.gzip`, and `packs.qf.single.gzip.max`. */
export async function measureSize(): Promise<Record<string, number>> {
  const names = Object.keys(ENTRY_POINTS) as EntryPoint[];
  const [bytes, typicalBundle, singleBundle] = await Promise.all([
    Promise.all(names.map(async (entry) => gzipBytes((await bundleEntry(entry)).code))),
    bundleCoreTypical(),
    bundlePackSingle(),
  ]);
  const measured: Record<string, number> = Object.fromEntries(names.map((entry, i) => [`${entry}.gzip`, bytes[i]!]));
  const typicalGzip = gzipBytes(typicalBundle.code);
  const singleGzip = gzipBytes(singleBundle.code);
  return {
    ...measured,
    "core.typical.gzip": typicalGzip,
    "core.gzip.max": measured["core.gzip"]!,
    "guide.gzip.max": measured["guide.gzip"]!,
    "packs.qf.single.gzip": singleGzip,
    "packs.qf.single.gzip.max": singleGzip,
  };
}

export interface PackTreeShakeCase {
  readonly pack: "qf" | "macro" | "futures" | "otel" | "analytics" | "genai" | "ops";
  readonly exported: string;
  readonly forbidden: readonly string[];
  readonly maxGzipBytes?: number;
}

export interface PackTreeShakeMeasurement {
  readonly pack: PackTreeShakeCase["pack"];
  readonly exported: string;
  readonly fullGzip: number;
  readonly singleGzip: number;
  readonly emptyBytes: number;
  readonly registrations: readonly string[];
}

export interface VerifyPackTreeShakingOptions {
  /** Specifier prefix before `<pack>` (default `"./dist/packs/"`; appends `".js"` unless starting with `@`). */
  readonly specifierPrefix?: string;
  /** Target platform passed to esbuild (default `"neutral"`). */
  readonly platform?: "neutral" | "browser";
}

/** Single-export tree-shaking assertions across all 7 published domain packs (`dist/packs/*.js`, issue #668). */
export const PUBLISHED_PACK_TREESHAKE_CASES: readonly PackTreeShakeCase[] = [
  {
    pack: "qf",
    exported: "sharpe",
    forbidden: ["stressGrid", "buildStressGrid", "bsGreeks", "mertonInvert", "zSpread", "parkinsonVol"],
    maxGzipBytes: 40_000,
  },
  {
    pack: "macro",
    exported: "fisherRealRate",
    forbidden: ["vintageAsOf", "buildVintageAsOf", "convertCurrency", "maturityWall", "regimeAttribution"],
  },
  {
    pack: "futures",
    exported: "rollYield",
    forbidden: ["panamaAdjust", "cheapestToDeliver", "continuousReturns", "seasonalZScore", "cotIndex"],
  },
  {
    pack: "otel",
    exported: "apdex",
    forbidden: ["serviceDependencies", "buildServiceDependencies", "redMetrics", "sloSummary", "logSummary", "correlateLogs"],
  },
  {
    pack: "analytics",
    exported: "abTest",
    forbidden: ["funnel", "retention", "sessionize", "dauMau", "attribution"],
  },
  {
    pack: "genai",
    exported: "genaiRoles",
    forbidden: ["costAttribution", "buildCostAttribution", "tokenUsage", "latencyMetrics", "evalSummary", "agentTraceTree"],
    maxGzipBytes: 10_000,
  },
  {
    pack: "ops",
    exported: "activeMerges",
    forbidden: ["queryLogSummary", "slowQueries", "fullScanQueries", "partHealth", "replicaHealth"],
  },
];

/**
 * Verifies that every published `dist/packs/*.js` bundle tree-shakes cleanly on single-export imports (#668):
 * - Empty import emits 0 bytes (module is side-effect-free).
 * - Unminified single-export bundle retains only `${pack}.${exported}` (zero leaked sibling `takes`/`dualFrame` registrations or forbidden symbols).
 * - Minified single-export gzip size stays strictly below the full pack bundle and any configured ceiling (`qf` `{ sharpe } <= 40 000 B`).
 */
export async function verifyPackTreeShaking(
  resolveDir: string,
  options: VerifyPackTreeShakingOptions = {},
): Promise<readonly PackTreeShakeMeasurement[]> {
  const prefix = options.specifierPrefix ?? "./dist/packs/";
  const suffix = prefix.startsWith("@") ? "" : ".js";
  const platform = options.platform ?? "neutral";
  const mainFields = platform === "browser" ? ["browser", "module", "main"] : ["module", "main"];
  const problems: string[] = [];

  const measurements = await Promise.all(
    PUBLISHED_PACK_TREESHAKE_CASES.map(async (c): Promise<PackTreeShakeMeasurement> => {
      const spec = `${prefix}${c.pack}${suffix}`;
      const common = {
        bundle: true,
        treeShaking: true,
        format: "esm" as const,
        target: "es2022",
        platform,
        mainFields,
        write: false as const,
        logLevel: "silent" as const,
      };
      const [fullRes, singleMinRes, singleUnminRes, emptyRes] = await Promise.all([
        build({ ...common, minify: true, stdin: { contents: `export * from ${JSON.stringify(spec)};\n`, resolveDir, loader: "js" } }),
        build({ ...common, minify: true, stdin: { contents: `export { ${c.exported} } from ${JSON.stringify(spec)};\n`, resolveDir, loader: "js" } }),
        build({ ...common, minify: false, stdin: { contents: `export { ${c.exported} } from ${JSON.stringify(spec)};\n`, resolveDir, loader: "js" } }),
        build({ ...common, minify: true, stdin: { contents: `import ${JSON.stringify(spec)};\n`, resolveDir, loader: "js" } }),
      ]);
      const fullGzip = gzipBytes(fullRes.outputFiles![0]!.contents);
      const singleGzip = gzipBytes(singleMinRes.outputFiles![0]!.contents);
      const emptyBytes = emptyRes.outputFiles![0]!.contents.byteLength;
      const unminText = singleUnminRes.outputFiles![0]!.text;

      const regRe = new RegExp(`\\b(?:takes|dualFrame)\\d*\\(\\s*"(${c.pack}\\.[A-Za-z0-9_]+)"`, "g");
      const registrations = [...new Set([...unminText.matchAll(regRe)].map((m) => m[1]!))].sort();
      const expectedReg = `${c.pack}.${c.exported}`;

      if (emptyBytes !== 0) {
        problems.push(`${spec}: empty import emitted ${emptyBytes} B (expected 0 B; top-level side-effect leak).`);
      }
      const leakedRegs = registrations.filter((r) => r !== expectedReg);
      if (leakedRegs.length > 0) {
        problems.push(`${spec} { ${c.exported} }: leaked unused pack registrations: ${leakedRegs.join(", ")}.`);
      }
      if (!registrations.includes(expectedReg)) {
        problems.push(`${spec} { ${c.exported} }: missing expected registration ${expectedReg} in unminified bundle (found [${registrations.join(", ")}]).`);
      }
      for (const name of c.forbidden) {
        if (new RegExp(`\\b${name}\\b`).test(unminText)) {
          problems.push(`${spec} { ${c.exported} }: leaked unused symbol ${name}.`);
        }
      }
      if (singleGzip >= fullGzip) {
        problems.push(`${spec} { ${c.exported} }: single-export gzip (${singleGzip} B) was not smaller than full pack (${fullGzip} B).`);
      }
      if (c.maxGzipBytes !== undefined && singleGzip > c.maxGzipBytes) {
        problems.push(`${spec} { ${c.exported} }: single-export gzip (${singleGzip} B) exceeds ceiling ${c.maxGzipBytes} B.`);
      }
      return { pack: c.pack, exported: c.exported, fullGzip, singleGzip, emptyBytes, registrations };
    }),
  );

  if (problems.length > 0) {
    throw new Error(`Published pack tree-shaking verification failed:\n- ${problems.join("\n- ")}`);
  }
  return measurements;
}

// ---------------------------------------------------------------------------
// Type-check cost
// ---------------------------------------------------------------------------

/** TypeScript compilers tested: current version and minimum supported floor. */
export const COMPILERS = {
  // Single-threaded so instantiation counts do not depend on worker scheduling (experiments/E11).
  current: { tsc: "node_modules/typescript/bin/tsc", flags: ["--singleThreaded"] },
  floor: { tsc: "node_modules/ts-floor/bin/tsc", flags: [] },
} as const;
export type Compiler = keyof typeof COMPILERS;

/** Compiler options matching `spec/tsconfig.json`. */
const OPTIONS = { noEmit: true, strict: true, target: "es2022", lib: ["es2022", "dom"], types: [] };

/**
 * Generates the fixed wide-catalog benchmark under `.scratch/` (git-ignored):
 * a 1,600-column table, a 300×40 catalog, and 5 columns with 200-value hint unions.
 */
export function writeGateProgram(directory = ".scratch/budgets"): string {
  mkdirSync(directory, { recursive: true });
  const contracts = `${directory.split("/").map(() => "..").join("/")}/spec/contracts`;
  const files = { "table-1600.ts": wideTable(1600, contracts), "catalog-300x40.ts": wideCatalog(300, 40, contracts), "hints-5x200.ts": hintUnions(5, 200, contracts) };
  for (const [name, source] of Object.entries(files)) writeFileSync(`${directory}/${name}`, source);
  writeFileSync(`${directory}/tsconfig.json`, `${JSON.stringify({ compilerOptions: OPTIONS, files: Object.keys(files) }, null, 2)}\n`);
  return `${directory}/tsconfig.json`;
}

export interface Diagnostics {
  /** Compiler error lines (non-empty invalidates the measurement). */
  readonly errors: string;
  readonly instantiations: number;
  readonly types: number;
  readonly memoryKB: number;
  readonly checkSeconds: number;
  readonly totalSeconds: number;
}

/** Parses `tsc --extendedDiagnostics` output. */
export function parseDiagnostics(output: string): Diagnostics {
  const field = (name: string): number => Number(new RegExp(`^${name}:\\s+([\\d.]+)`, "m").exec(output)?.[1] ?? Number.NaN);
  return {
    errors: output.split("\n").filter((line) => /error TS\d+/.test(line)).join("\n"),
    instantiations: field("Instantiations"),
    types: field("Types"),
    memoryKB: field("Memory used"),
    checkSeconds: field("Check time"),
    totalSeconds: field("Total time"),
  };
}

export function check(compiler: Compiler, project: string): Promise<Diagnostics> {
  const { tsc, flags } = COMPILERS[compiler];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsc, "-p", project, "--pretty", "false", "--extendedDiagnostics", ...flags]);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => {
      const diagnostics = parseDiagnostics(output);
      resolve(code === 0 && Number.isFinite(diagnostics.instantiations) ? diagnostics : { ...diagnostics, errors: diagnostics.errors || output.trim() || `tsc exited with code ${code}` });
    });
  });
}

export async function measureTypes(compilers: readonly Compiler[]): Promise<{ readonly measured: Record<string, number>; readonly errors: string }> {
  const project = writeGateProgram();
  const checked = await Promise.all(compilers.map((compiler) => check(compiler, project)));
  const measured: Record<string, number> = {};
  compilers.forEach((compiler, i) => {
    measured[`types.${compiler}.instantiations`] = checked[i]!.instantiations;
    measured[`types.${compiler}.seconds.max`] = checked[i]!.checkSeconds;
  });
  return { measured, errors: checked.map(({ errors }) => errors).filter(Boolean).join("\n") };
}

/** Returns compilers that have `types.<compiler>.*` rows in BUDGETS.md. */
export const heldCompilers = (budgets: readonly Budget[]): Compiler[] =>
  (Object.keys(COMPILERS) as Compiler[]).filter((compiler) => budgets.some(({ id }) => id.startsWith(`types.${compiler}.`)));

// ---------------------------------------------------------------------------
// Gate runners
// ---------------------------------------------------------------------------

export interface GateResult {
  readonly ok: boolean;
  readonly note: string;
  readonly output: string;
}

const stated = (): Budget[] => parseBudgets(readFileSync("BUDGETS.md", "utf8"));
/** Splits BUDGETS.md rows between the `type cost` (`types.*`) and `size` (all other) gates. */
const only = (budgets: readonly Budget[], gate: "size" | "types"): Budget[] => budgets.filter(({ id }) => id.startsWith("types.") === (gate === "types"));
const pinnedAt = (budgets: readonly Budget[], id: string): number => budgets.find((budget) => budget.id === id)?.pinned ?? Number.NaN;

/** Checks zero runtime dependencies and bundle sizes against BUDGETS.md. */
export async function sizeGate(): Promise<GateResult> {
  const dependencies = Object.keys((JSON.parse(readFileSync("package.json", "utf8")) as { dependencies?: object }).dependencies ?? {});
  if (dependencies.length) return { ok: false, note: "", output: `chdf must have zero runtime dependencies (spec §3.2). Found: ${dependencies.join(", ")}` };
  const budgets = only(stated(), "size");
  const measured = await measureSize();
  const result = verdict(budgets, measured);
  const kB = (bytes: number): string => (bytes / 1000).toFixed(1);
  const note = `core ${kB(measured["core.gzip"]!)} kB gzip (typical ${kB(measured["core.typical.gzip"]!)}, pinned ${kB(pinnedAt(budgets, "core.gzip"))}, ceiling ${kB(pinnedAt(budgets, "core.gzip.max"))}); chdf/guide ${kB(measured["guide.gzip"]!)} (pinned ${kB(pinnedAt(budgets, "guide.gzip"))}); chdf/arrow ${kB(measured["arrow.gzip"]!)} (pinned ${kB(pinnedAt(budgets, "arrow.gzip"))}); chdf/sealed ${kB(measured["sealed.gzip"]!)} (pinned ${kB(pinnedAt(budgets, "sealed.gzip"))})`;
  return { ok: result.ok, note, output: [note, ...result.problems].join("\n") };
}

/** Checks type-instantiation counts and check time on the wide-catalog benchmark. */
export async function typeCostGate(): Promise<GateResult> {
  const budgets = only(stated(), "types");
  const compilers = heldCompilers(budgets);
  if (!compilers.length) return { ok: false, note: "", output: "BUDGETS.md has no type-check cost rows; expected `types.current.instantiations` (decision 0010)." };
  const { measured, errors } = await measureTypes(compilers);
  if (errors) return { ok: false, note: "", output: `Wide-catalog benchmark (tools/widecatalog.ts) failed to type-check against contracts:\n${errors}` };
  const result = verdict(budgets, measured);
  const note = `wide catalog: ${compilers.map((compiler) => `${Math.round(measured[`types.${compiler}.instantiations`]! / 1000)}k instantiations (${compiler}, ${measured[`types.${compiler}.seconds.max`]!.toFixed(1)}s)`).join("; ")}`;
  return { ok: result.ok, note, output: [note, ...result.problems].join("\n") };
}

// ---------------------------------------------------------------------------
// npm run budgets
// ---------------------------------------------------------------------------

if (import.meta.main) {
  // Measure both compilers even if only one is gated in BUDGETS.md.
  const types = await measureTypes(Object.keys(COMPILERS) as Compiler[]);
  if (types.errors) {
    console.error(types.errors);
    process.exit(1);
  }
  const everything = { ...(await measureSize()), ...types.measured };
  const held = new Set(stated().map(({ id }) => id));
  const measured = Object.fromEntries(Object.entries(everything).filter(([id]) => held.has(id)));
  if (process.argv.includes("--pin")) {
    const before = readFileSync("BUDGETS.md", "utf8");
    const after = pin(before, measured);
    writeFileSync("BUDGETS.md", after);
    console.log(after === before ? "BUDGETS.md is already up to date." : "Updated BUDGETS.md. Review the diff and explain any changes in the PR.");
  }
  const result = verdict(stated(), measured);
  console.log(result.lines.join("\n"));
  for (const [id, value] of Object.entries(everything)) if (!held.has(id)) console.log(`${id.padEnd(30)} ${group(value).padStart(9)}   measured, not gated`);
  if (!result.ok) console.error(`\n${result.problems.join("\n")}`);
  process.exit(result.ok ? 0 : 1);
}
