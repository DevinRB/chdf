// The budgets: what BUDGETS.md states, measured again and compared (spec §3.2,
// §4.6; decision 0010). BUDGETS.md is the only place a number lives. This file
// reads the table there, measures each row, and says which rows are broken.
//
//   npm run budgets            measure and print every row
//   npm run budgets -- --pin   write what was measured into BUDGETS.md
//
// Two gates call it (tools/gates.ts): `size`, for every entry point that is
// built (decision 0022), and `type cost`. Which compilers
// `type cost` runs is decided by which rows BUDGETS.md has.
//
// What is compared is chosen to be the same on every machine: bytes of a
// minified bundle, and the compiler's count of type instantiations for a fixed
// program. Seconds appear only as ceilings far above anything measured, because
// a shared CI runner's clock is not a measuring instrument.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { build, type Metafile } from "esbuild";
import { hintUnions, wideCatalog, wideTable } from "./widecatalog.ts";

// ---------------------------------------------------------------------------
// BUDGETS.md
// ---------------------------------------------------------------------------

export interface Budget {
  /** The name in the first cell, for example `core.gzip`. */
  readonly id: string;
  /** The number in the second cell, in the row's unit. */
  readonly pinned: number;
  /**
   * A fraction: the row is a measurement, and the gate fails when the value
   * leaves `pinned × (1 ± margin)`. Or `"ceiling"`: the row is a limit, and
   * the gate fails above `pinned` itself.
   */
  readonly margin: number | "ceiling";
}

const ROW = /^\| `([a-z0-9.]+)` \| ([\d ]+(?:\.\d+)?) ?([A-Za-z]*) \| (ceiling|\d+(?:\.\d+)? %) \|/;

/** The lines of a document that can be rows: the ones outside a fenced block, where a row is an example. */
function rows(markdown: string): { readonly line: string; readonly match: RegExpExecArray | null }[] {
  let fenced = false;
  return markdown.split("\n").map((line) => {
    if (line.startsWith("```")) fenced = !fenced;
    return { line, match: fenced ? null : ROW.exec(line) };
  });
}

/** Every row of BUDGETS.md whose first cell is a budget name in backticks. */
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

/** BUDGETS.md with every measured row set to `measured`. Ceilings are a person's to move. */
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
  /** One line per budget, for `npm run budgets`. */
  readonly lines: readonly string[];
  /** What is broken, and what to do about it. Empty when `ok`. */
  readonly problems: readonly string[];
}

/**
 * Compares what was measured with what BUDGETS.md states. Pure, so that a test
 * can hand it a worse number without touching a file.
 *
 * A measured row fails above its margin (a regression) and below it (the pin
 * is stale, and a stale pin would let the next regression through). A budget
 * nobody measured and a measurement with no budget both fail: that is what
 * keeps the document and the gate from drifting apart.
 */
export function verdict(budgets: readonly Budget[], measured: Readonly<Record<string, number>>): Verdict {
  const lines: string[] = [];
  const problems: string[] = [];
  const stated = new Set<string>();
  for (const { id, pinned, margin } of budgets) {
    if (stated.has(id)) problems.push(`${id}: BUDGETS.md states it twice.`);
    stated.add(id);
    const now = measured[id];
    if (now === undefined) {
      problems.push(`${id}: BUDGETS.md states it, and no gate measures it.`);
      continue;
    }
    if (margin === "ceiling") {
      lines.push(`${id.padEnd(30)} ${group(now).padStart(9)}   ceiling ${group(pinned)}`);
      if (now > pinned) problems.push(`${id}: ${group(now)} is over the ceiling of ${group(pinned)} in BUDGETS.md. A ceiling moves by a decision record, not by a pin.`);
      continue;
    }
    const high = pinned * (1 + margin);
    const low = pinned * (1 - margin);
    const drift = pinned === 0 ? 0 : ((now - pinned) / pinned) * 100;
    lines.push(`${id.padEnd(30)} ${group(now).padStart(9)}   pinned ${group(pinned)} ±${margin * 100} % (${drift >= 0 ? "+" : ""}${drift.toFixed(1)} %)`);
    if (now > high) {
      problems.push(`${id}: ${group(now)} is ${drift.toFixed(1)} % over the ${group(pinned)} pinned in BUDGETS.md (margin ${margin * 100} %). If the growth is what the change is for, \`npm run budgets -- --pin\` and say why in the pull request. Otherwise the code changes.`);
    } else if (now < low) {
      problems.push(`${id}: ${group(now)} is ${(-drift).toFixed(1)} % under the ${group(pinned)} pinned in BUDGETS.md (margin ${margin * 100} %). \`npm run budgets -- --pin\`, so that the gate holds the gain.`);
    }
  }
  for (const id of Object.keys(measured)) if (!stated.has(id)) problems.push(`${id}: measured, and BUDGETS.md has no row for it.`);
  return { ok: problems.length === 0, lines, problems };
}

// ---------------------------------------------------------------------------
// Size
// ---------------------------------------------------------------------------

/** The entry points that are built, each with the file a bundler starts from (spec §3.2; package.json `exports`). */
export const ENTRY_POINTS = { core: "src/index.ts", guide: "src/guide.ts", source: "src/source.ts", arrow: "src/arrow.ts", model: "src/model.ts", sealed: "src/sealed.ts", "packs.ts": "src/packs/ts.ts", "packs.exact": "src/packs/exact.ts", local: "src/local.ts" } as const;
export type EntryPoint = keyof typeof ENTRY_POINTS;

/** One entry point as a user's bundler would ship it: one minified ES module. The same method for each. */
export async function bundleEntry(entry: EntryPoint): Promise<{ readonly code: Uint8Array; readonly metafile: Metafile }> {
  const isPack = entry.startsWith("packs.");
  const bundle = await build({
    entryPoints: [ENTRY_POINTS[entry]],
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: isPack ? ["chdf"] : [],
    plugins: isPack
      ? [{ name: "ext-chdf", setup(b) { b.onResolve({ filter: /^\.\.\/index\.ts$/ }, () => ({ path: "chdf", external: true })); } }]
      : [],
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  return { code: bundle.outputFiles[0]!.contents, metafile: bundle.metafile };
}

/** The core entry point, `chdf`. */
export const bundleCore = (): ReturnType<typeof bundleEntry> => bundleEntry("core");

/** zlib's default level, as the `size` gate has always measured it. */
export const gzipBytes = (code: Uint8Array): number => gzipSync(code).length;

/** Every entry point's `<name>.gzip`, and the core against its ceiling. */
export async function measureSize(): Promise<Record<string, number>> {
  const names = Object.keys(ENTRY_POINTS) as EntryPoint[];
  const bytes = await Promise.all(names.map(async (entry) => gzipBytes((await bundleEntry(entry)).code)));
  const measured: Record<string, number> = Object.fromEntries(names.map((entry, i) => [`${entry}.gzip`, bytes[i]!]));
  return { ...measured, "core.gzip.max": measured["core.gzip"]! };
}

// ---------------------------------------------------------------------------
// Type-check cost
// ---------------------------------------------------------------------------

/** The compilers a user may have: the newest, and the oldest the contracts support. */
export const COMPILERS = {
  // One checker, so that the count does not depend on how the compiler shares
  // files between threads (measured: experiments/E11).
  current: { tsc: "node_modules/typescript/bin/tsc", flags: ["--singleThreaded"] },
  floor: { tsc: "node_modules/ts-floor/bin/tsc", flags: [] },
} as const;
export type Compiler = keyof typeof COMPILERS;

/** The compiler options of `spec/tsconfig.json`, which is how the contracts are checked. */
const OPTIONS = { noEmit: true, strict: true, target: "es2022", lib: ["es2022", "dom"], types: [] };

/**
 * The program the gate checks: a 1 600-column table with five chains, a
 * catalog of 300 tables of 40 columns with three, and five columns that each
 * suggest 200 values. Written under `.scratch/`, which git ignores.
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
  /** Compiler errors. A program that does not check has no cost worth stating. */
  readonly errors: string;
  readonly instantiations: number;
  readonly types: number;
  readonly memoryKB: number;
  readonly checkSeconds: number;
  readonly totalSeconds: number;
}

/** Reads `tsc --extendedDiagnostics`, whose layout both compilers share. */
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
      resolve(code === 0 && Number.isFinite(diagnostics.instantiations) ? diagnostics : { ...diagnostics, errors: diagnostics.errors || output.trim() || `tsc exited with ${code}` });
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

/** The compilers BUDGETS.md has a row for. A compiler with no row is not run: the document decides what a commit pays for. */
export const heldCompilers = (budgets: readonly Budget[]): Compiler[] =>
  (Object.keys(COMPILERS) as Compiler[]).filter((compiler) => budgets.some(({ id }) => id.startsWith(`types.${compiler}.`)));

// ---------------------------------------------------------------------------
// The gates
// ---------------------------------------------------------------------------

export interface GateResult {
  readonly ok: boolean;
  readonly note: string;
  readonly output: string;
}

const stated = (): Budget[] => parseBudgets(readFileSync("BUDGETS.md", "utf8"));
/** The rows a gate owns: `type cost` has the `types.` rows, and `size` every other, so that none is ignored. */
const only = (budgets: readonly Budget[], gate: "size" | "types"): Budget[] => budgets.filter(({ id }) => id.startsWith("types.") === (gate === "types"));
const pinnedAt = (budgets: readonly Budget[], id: string): number => budgets.find((budget) => budget.id === id)?.pinned ?? Number.NaN;

/** The entry points that are built: no dependencies, and the sizes BUDGETS.md states. */
export async function sizeGate(): Promise<GateResult> {
  const dependencies = Object.keys((JSON.parse(readFileSync("package.json", "utf8")) as { dependencies?: object }).dependencies ?? {});
  if (dependencies.length) return { ok: false, note: "", output: `chdf has no run-time dependencies (spec §3.2). Found: ${dependencies.join(", ")}` };
  const budgets = only(stated(), "size");
  const measured = await measureSize();
  const result = verdict(budgets, measured);
  const kB = (bytes: number): string => (bytes / 1000).toFixed(1);
  const note = `core is ${kB(measured["core.gzip"]!)} kB gzip: pinned at ${kB(pinnedAt(budgets, "core.gzip"))}, ceiling ${kB(pinnedAt(budgets, "core.gzip.max"))}; chdf/guide is ${kB(measured["guide.gzip"]!)}: pinned at ${kB(pinnedAt(budgets, "guide.gzip"))}; chdf/source is ${kB(measured["source.gzip"]!)}: pinned at ${kB(pinnedAt(budgets, "source.gzip"))}; chdf/arrow is ${kB(measured["arrow.gzip"]!)}: pinned at ${kB(pinnedAt(budgets, "arrow.gzip"))}; chdf/model is ${kB(measured["model.gzip"]!)}: pinned at ${kB(pinnedAt(budgets, "model.gzip"))}; chdf/sealed is ${kB(measured["sealed.gzip"]!)}: pinned at ${kB(pinnedAt(budgets, "sealed.gzip"))}; chdf/packs/ts is ${kB(measured["packs.ts.gzip"]!)}: pinned at ${kB(pinnedAt(budgets, "packs.ts.gzip"))}; chdf/packs/exact is ${kB(measured["packs.exact.gzip"]!)}: pinned at ${kB(pinnedAt(budgets, "packs.exact.gzip"))}; chdf/local is ${kB(measured["local.gzip"]!)}: pinned at ${kB(pinnedAt(budgets, "local.gzip"))}`;
  return { ok: result.ok, note, output: [note, ...result.problems].join("\n") };
}

/** The contracts on a wide catalog: the work the compiler does, on each compiler BUDGETS.md holds. */
export async function typeCostGate(): Promise<GateResult> {
  const budgets = only(stated(), "types");
  const compilers = heldCompilers(budgets);
  if (!compilers.length) return { ok: false, note: "", output: "BUDGETS.md holds no type-check cost: it needs a `types.current.instantiations` row (decision 0010)." };
  const { measured, errors } = await measureTypes(compilers);
  if (errors) return { ok: false, note: "", output: `The wide-catalog program (tools/widecatalog.ts) does not type-check against the contracts:\n${errors}` };
  const result = verdict(budgets, measured);
  const note = `wide catalog: ${compilers.map((compiler) => `${Math.round(measured[`types.${compiler}.instantiations`]! / 1000)}k instantiations on ${compiler === "floor" ? "the floor" : compiler}, checked in ${measured[`types.${compiler}.seconds.max`]!.toFixed(1)} s`).join("; ")}`;
  return { ok: result.ok, note, output: [note, ...result.problems].join("\n") };
}

// ---------------------------------------------------------------------------
// npm run budgets
// ---------------------------------------------------------------------------

if (import.meta.main) {
  // Both compilers, whether or not a gate holds both: this is also how the floor is measured.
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
    console.log(after === before ? "BUDGETS.md already says what was measured." : "BUDGETS.md re-pinned. Read the diff before you commit it, and say in the pull request why the number moved.");
  }
  const result = verdict(stated(), measured);
  console.log(result.lines.join("\n"));
  for (const [id, value] of Object.entries(everything)) if (!held.has(id)) console.log(`${id.padEnd(30)} ${group(value).padStart(9)}   measured, not held`);
  if (!result.ok) console.error(`\n${result.problems.join("\n")}`);
  process.exit(result.ok ? 0 : 1);
}
