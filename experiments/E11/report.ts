// E11: the tables of README.md, from the JSON that measure.ts wrote.
//
//   node experiments/E11/report.ts experiments/E11/results.*.json
//
// The newest commit's files go first: the per-module and surface tables are about the first file.

import { readFileSync } from "node:fs";

interface Spread {
  readonly median: number;
  readonly min: number;
  readonly max: number;
}
interface Config {
  readonly instantiations: number;
  readonly instantiationsVaried: false | readonly number[];
  readonly types: number;
  readonly checkSeconds: Spread;
  readonly totalSeconds: Spread;
  readonly wallSeconds: Spread;
  readonly memoryMB: Spread;
}
type Case = { readonly about: string; readonly sourceBytes: number } & Record<"current" | "current-1" | "floor", Config>;
interface Results {
  readonly machine: Record<string, string | number>;
  readonly size: {
    readonly minified: number;
    readonly gzip: number;
    readonly gzip9: number;
    readonly brotli: number;
    readonly modules: readonly { readonly path: string; readonly minified: number; readonly gzipShare: number }[];
    readonly surface: { readonly built: number; readonly total: number; readonly coreBuilt: number; readonly coreTotal: number; readonly groups: readonly { readonly group: string; readonly built: number; readonly total: number }[] };
    readonly projection: { readonly bytes: number; readonly bytesPerBuiltMember: number };
  };
  readonly flechette: { readonly version: string; readonly everything: { readonly minified: number; readonly gzip: number }; readonly decodeOnly: { readonly minified: number; readonly gzip: number } } | string;
  /** Absent from a file written with `--size-only`. */
  readonly types?: Readonly<Record<string, Case>>;
  readonly gate?: Record<"current" | "current-1" | "floor", Config>;
}
type Timed = Results & { readonly types: Readonly<Record<string, Case>>; readonly gate: Record<"current" | "current-1" | "floor", Config> };

const files = process.argv.slice(2);
if (!files.length) throw new Error("usage: node experiments/E11/report.ts results.<commit>.node22.json [more results]");
const all = files.map((file) => JSON.parse(readFileSync(file, "utf8")) as Results);
const [first] = all as [Results, ...Results[]];
const timed = all.filter((r): r is Timed => r.types !== undefined && r.gate !== undefined);
const [firstTimed] = timed as [Timed, ...Timed[]];

const label = (r: Results): string => `${String(r.machine["base"])}, Node ${String(r.machine["node"]).replace(/^v(\d+)\..*/, "$1")}${r.types ? "" : ", size only"}`;
const n = (value: number): string => String(Math.round(value)).replace(/\B(?=(\d{3})+$)/g, " ");
const s = (value: number): string => value.toFixed(2);
const range = (spread: Spread): string => `${s(spread.median)} (${s(spread.min)}–${s(spread.max)})`;
const table = (head: readonly string[], align: readonly string[], rows: readonly (readonly (string | number)[])[]): string =>
  [`| ${head.join(" | ")} |`, `| ${align.join(" | ")} |`, ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n");

console.log("### Machine\n");
console.log(table(["", ...all.map(label)], [":--", ...all.map(() => ":--")], ["base", "cpu", "cores", "memoryGB", "kernel", "zlib", "typescript", "floor", "esbuild", "runs", "at"].map((key) => [key, ...all.map((r) => String(r.machine[key]))])));

console.log("\n### Core entry point\n");
console.log(table(["", ...all.map(label)], [":--", ...all.map(() => "--:")], [
  ["Minified, bytes", ...all.map((r) => n(r.size.minified))],
  ["gzip (zlib default level), bytes", ...all.map((r) => n(r.size.gzip))],
  ["gzip level 9, bytes", ...all.map((r) => n(r.size.gzip9))],
  ["Brotli (default), bytes", ...all.map((r) => n(r.size.brotli))],
]));

// One row per commit measured: the points the projection is drawn through.
const points = [...new Map(all.map((r) => [String(r.machine["base"]), r])).values()].sort((a, b) => a.size.gzip - b.size.gzip);
console.log("\n### Size against surface built, per commit measured\n");
console.log(table(["Commit", "Core members built", "Of", "gzip, bytes", "Bytes per built member", "Straight line to the whole core"], [":--", "--:", "--:", "--:", "--:", "--:"], points.map((r) => [String(r.machine["base"]), r.size.surface.coreBuilt, r.size.surface.coreTotal, n(r.size.gzip), r.size.projection.bytesPerBuiltMember, n(r.size.projection.bytes)])));
console.log("\nThe last column is a projection, not a measurement.");

console.log(`\n### Core by module at ${String(first.machine["base"])} (minified bytes measured; the gzip share is apportioned)\n`);
console.log(table(["Module", "Minified", "Share", "gzip share"], [":--", "--:", "--:", "--:"], first.size.modules.map((m) => [`\`${m.path}\``, n(m.minified), `${((m.minified / first.size.minified) * 100).toFixed(0)} %`, n(m.gzipShare)])));

console.log(`\n### Surface built at ${String(first.machine["base"])} (dogfood/coverage.ts)\n`);
console.log(table(["Group", "Built", "Specified"], [":--", "--:", "--:"], [...first.size.surface.groups.map((g) => [g.group, g.built, g.total]), ["**All**", first.size.surface.built, first.size.surface.total], ["**Core entry point** (all but local frames)", first.size.surface.coreBuilt, first.size.surface.coreTotal]]));

if (typeof first.flechette !== "string") {
  console.log(`\n### Flechette ${first.flechette.version}, bundled and minified the same way\n`);
  console.log(table(["Import", "Minified", "gzip"], [":--", "--:", "--:"], [["Everything (`export *`)", n(first.flechette.everything.minified), n(first.flechette.everything.gzip)], ["`tableFromIPC` only", n(first.flechette.decodeOnly.minified), n(first.flechette.decodeOnly.gzip)]]));
}

// Each file is one session of runs. The spread of the sessions' medians is the honest width of a time.
const across = (pick: (r: Timed) => number): string => {
  const values = timed.map(pick);
  const [low, high] = [Math.min(...values), Math.max(...values)];
  return low === high ? s(low) : `${s(low)}–${s(high)}`;
};
console.log(`\n### Type-check cost in brief: the range of the medians of ${timed.length} sessions\n`);
console.log(table(
  ["Case", "Instantiations, 7.0 / 5.0", "Check s, 7.0", "Check s, 5.0", "Total s, 5.0", "Memory MB, 7.0 / 5.0"],
  [":--", "--:", "--:", "--:", "--:", "--:"],
  [...Object.keys(firstTimed.types).map((name) => [name, (r: Timed): Record<"current" | "current-1" | "floor", Config> => r.types[name]!] as const), ["**gate program**", (r: Timed) => r.gate] as const].map(([name, of]) => [
    name,
    `${n(of(firstTimed).current.instantiations)} / ${n(of(firstTimed).floor.instantiations)}`,
    across((r) => of(r).current.checkSeconds.median),
    across((r) => of(r).floor.checkSeconds.median),
    across((r) => of(r).floor.totalSeconds.median),
    `${Math.max(...timed.map((r) => of(r).current.memoryMB.median))} / ${Math.max(...timed.map((r) => of(r).floor.memoryMB.median))}`,
  ]),
));
console.log(`\nOne checker (\`--singleThreaded\`), the gate program: ${n(firstTimed.gate["current-1"].instantiations)} instantiations, check ${across((r) => r.gate["current-1"].checkSeconds.median)} s.`);

for (const results of timed) {
  console.log(`\n### Type-check cost at ${label(results)}: median (min–max) of ${String(results.machine["runs"])} runs\n`);
  const rows = [...Object.entries(results.types).map(([name, c]) => [name, c] as const), ["**gate program**", { about: "table-1600 + catalog-300x40 + hints-5x200 as one program", sourceBytes: 0, ...results.gate } as Case] as const];
  console.log(table(
    ["Case", "Instantiations: current / one checker / floor", "Check s, current", "Check s, one checker", "Check s, floor", "Total s, floor", "Memory MB: current / floor"],
    [":--", "--:", "--:", "--:", "--:", "--:", "--:"],
    rows.map(([name, c]) => [name, `${n(c.current.instantiations)} / ${n(c["current-1"].instantiations)} / ${n(c.floor.instantiations)}`, range(c.current.checkSeconds), range(c["current-1"].checkSeconds), range(c.floor.checkSeconds), range(c.floor.totalSeconds), `${c.current.memoryMB.median} / ${c.floor.memoryMB.median}`]),
  ));
  const varied = rows.filter(([, c]) => c.current.instantiationsVaried || c["current-1"].instantiationsVaried || c.floor.instantiationsVaried).map(([name]) => name);
  console.log(`\nInstantiation counts that differed between runs: ${varied.length ? varied.join(", ") : "none"}.`);
}

console.log("\n### Cases\n");
console.log(table(["Case", "What", "Source bytes"], [":--", ":--", "--:"], Object.entries(firstTimed.types).map(([name, c]) => [name, c.about, n(c.sourceBytes)])));
