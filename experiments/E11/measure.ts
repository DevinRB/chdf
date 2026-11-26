// E11: budgets from measurement (issue #22). Measures what BUDGETS.md states
// and what experiments/E11/README.md reports, and writes it all as JSON.
//
//   node experiments/E11/measure.ts [--runs 7] [--out experiments/E11/results.<commit>.node22.json]
//                                   [--size-only]   the bundle alone, which takes a second
//                                   [--flechette <directory holding node_modules/@uwdata/flechette>]
//
// Run from the repository root, on an idle machine. Type checks run one at a
// time, so that they do not compete with each other.

import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { build } from "esbuild";
import { coverage } from "../../dogfood/coverage.ts";
import { bundleCore, check, gzipBytes, parseDiagnostics, writeGateProgram, COMPILERS, type Compiler, type Diagnostics } from "../../tools/budgets.ts";
import { CASES, hintUnions, type Case } from "../../tools/widecatalog.ts";
import { spawnSync } from "node:child_process";

const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
const runs = Number(arg("runs") ?? 7);
// The commit of main that was measured: the numbers are about it, and about nothing later.
const base = spawnSync("git", ["merge-base", "HEAD", "origin/main"], { encoding: "utf8" }).stdout.trim().slice(0, 7) || "unknown";
const sizeOnly = process.argv.includes("--size-only");
const out = arg("out") ?? `experiments/E11/results.${base}.${sizeOnly ? "size" : `node${process.versions.node.split(".")[0]}`}.json`;

const version = (name: string): string => (JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8")) as { version: string }).version;
const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const spread = (values: readonly number[]): { median: number; min: number; max: number } => ({ median: median(values), min: Math.min(...values), max: Math.max(...values) });

// ---------------------------------------------------------------------------
// The machine
// ---------------------------------------------------------------------------

const machine = {
  base,
  cpu: cpus()[0]?.model ?? "unknown",
  cores: cpus().length,
  memoryGB: Math.round(totalmem() / 2 ** 30),
  kernel: release(),
  node: process.version,
  zlib: process.versions.zlib,
  typescript: version("typescript"),
  floor: version("ts-floor"),
  esbuild: version("esbuild"),
  runs,
  at: new Date().toISOString(),
};
console.error(machine);

// ---------------------------------------------------------------------------
// Size of the core entry point
// ---------------------------------------------------------------------------

const { code, metafile } = await bundleCore();
const output = Object.values(metafile.outputs)[0]!;
const modules = Object.entries(output.inputs)
  // gzip is of the whole bundle; a module's share of it is apportioned by its minified bytes, not measured.
  .map(([path, { bytesInOutput }]) => ({ path, minified: bytesInOutput, gzipShare: Math.round((bytesInOutput / code.length) * gzipBytes(code)) }))
  .sort((a, b) => b.minified - a.minified);

const covered = coverage();
// What belongs to the core entry point (spec §3.2): everything but the local frames.
const core = covered.groups.filter(({ group }) => group !== "Local frames");
const built = core.reduce((sum, g) => sum + g.built, 0);
const total = core.reduce((sum, g) => sum + g.total, 0);

const size = {
  minified: code.length,
  gzip: gzipBytes(code),
  gzip9: gzipSync(code, { level: 9 }).length,
  brotli: brotliCompressSync(code).length,
  modules,
  surface: { built: covered.built, total: covered.total, coreBuilt: built, coreTotal: total, groups: covered.groups },
  // One point and a straight line through the origin: a projection, not a measurement.
  projection: { method: "gzip × core members specified ÷ core members built", bytes: Math.round((gzipBytes(code) * total) / built), bytesPerBuiltMember: Math.round(gzipBytes(code) / built) },
};
console.error(`core: ${size.minified} B minified, ${size.gzip} B gzip, ${size.brotli} B brotli; ${built}/${total} core members built`);

// ---------------------------------------------------------------------------
// Flechette, for the "about 14 KB" in spec §3.2. Not a dependency: pass a
// directory where it is installed.
// ---------------------------------------------------------------------------

let flechette: unknown = "not measured: pass --flechette <directory>";
const where = arg("flechette");
if (where) {
  const measure = async (contents: string): Promise<{ minified: number; gzip: number }> => {
    const bundle = await build({ stdin: { contents, resolveDir: where, loader: "js" }, bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral", mainFields: ["module", "main"], write: false, logLevel: "silent" });
    const bytes = bundle.outputFiles[0]!.contents;
    return { minified: bytes.length, gzip: gzipBytes(bytes) };
  };
  flechette = {
    version: (JSON.parse(readFileSync(`${where}/node_modules/@uwdata/flechette/package.json`, "utf8")) as { version: string }).version,
    everything: await measure('export * from "@uwdata/flechette";'),
    decodeOnly: await measure('export { tableFromIPC } from "@uwdata/flechette";'),
  };
  console.error("flechette", flechette);
}

if (sizeOnly) {
  writeFileSync(out, `${JSON.stringify({ machine, size, flechette }, null, 2)}\n`);
  console.error(`wrote ${out}`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Type-check cost
// ---------------------------------------------------------------------------

const directory = ".scratch/e11";
mkdirSync(directory, { recursive: true });
const OPTIONS = { noEmit: true, strict: true, target: "es2022", lib: ["es2022", "dom"], types: [] };

/** `current` as a user runs it, `current-1` with one checker (what the gate counts), and the floor. */
const CONFIGS: readonly { readonly name: string; readonly compiler: Compiler; readonly flags: readonly string[] }[] = [
  { name: "current", compiler: "current", flags: [] },
  { name: "current-1", compiler: "current", flags: ["--singleThreaded"] },
  { name: "floor", compiler: "floor", flags: [] },
];

function once(config: (typeof CONFIGS)[number], project: string): Diagnostics & { wallSeconds: number } {
  const at = performance.now();
  const child = spawnSync(process.execPath, [COMPILERS[config.compiler].tsc, "-p", project, "--pretty", "false", "--extendedDiagnostics", ...config.flags], { encoding: "utf8" });
  const wallSeconds = (performance.now() - at) / 1000;
  const diagnostics = parseDiagnostics(child.stdout + child.stderr);
  if (child.status !== 0 || diagnostics.errors) throw new Error(`${project} on ${config.name}:\n${child.stdout}${child.stderr}`);
  return { ...diagnostics, wallSeconds };
}

function repeated(project: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const config of CONFIGS) {
    const samples = Array.from({ length: runs }, () => once(config, project));
    const counts = new Set(samples.map((s) => s.instantiations));
    result[config.name] = {
      instantiations: samples[0]!.instantiations,
      instantiationsVaried: counts.size > 1 ? [...counts] : false,
      types: samples[0]!.types,
      checkSeconds: spread(samples.map((s) => s.checkSeconds)),
      totalSeconds: spread(samples.map((s) => s.totalSeconds)),
      wallSeconds: spread(samples.map((s) => Number(s.wallSeconds.toFixed(3)))),
      memoryMB: spread(samples.map((s) => Math.round(s.memoryKB / 1024))),
    };
  }
  return result;
}

const extra: readonly Case[] = [
  { name: "hints-5x50", about: "Five columns with 50 suggested values each", source: (c) => hintUnions(5, 50, c) },
  { name: "hints-5x800", about: "Five columns with 800 suggested values each", source: (c) => hintUnions(5, 800, c) },
  { name: "hints-5x3200", about: "Five columns with 3 200 suggested values each", source: (c) => hintUnions(5, 3200, c) },
];

const types: Record<string, unknown> = {};
for (const { name, about, source } of [...CASES, ...extra]) {
  const text = source("../../spec/contracts");
  writeFileSync(`${directory}/${name}.ts`, text);
  writeFileSync(`${directory}/${name}.json`, JSON.stringify({ compilerOptions: OPTIONS, files: [`${name}.ts`] }));
  types[name] = { about, sourceBytes: text.length, ...repeated(`${directory}/${name}.json`) };
  console.error(name, JSON.stringify(types[name]));
}

// The program the gate checks, measured the same way.
const gateProject = writeGateProgram(`${directory}/gate`);
const gate = repeated(gateProject);
console.error("gate program", JSON.stringify(gate));

// And once through the gate's own code path, both compilers at the same time.
const [current, floor] = await Promise.all([check("current", gateProject), check("floor", gateProject)]);

writeFileSync(out, `${JSON.stringify({ machine, size, flechette, types, gate, gateAsRun: { current, floor } }, null, 2)}\n`);
console.error(`wrote ${out}`);
