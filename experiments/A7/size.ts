// Experiment A7: what roles cost the core entry point.
//
// The core is bundled as the `size` gate bundles it (tools/budgets.ts), once as it is and once with the body of
// src/roles.ts taken out: the file replaced by one that exports the same names and does nothing. The difference is what
// the rules cost. The rest of what roles cost (carrying them on a frame, reading them from a snapshot, declaring them)
// stays in both bundles, and is the growth of the core less this.
//
//   node experiments/A7/size.ts      prints the two sizes and their difference, in gzip bytes
//
// Nothing in the working tree is changed: the copy is made under the system's temporary directory.

import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { gzipBytes } from "../../tools/budgets.ts";

const root = new URL("../../", import.meta.url).pathname;

/** src/roles.ts with nothing in it: its exports, each the least that type-checks and runs. */
const EMPTY = `
export type Facts = { roles: object; inferred: ReadonlySet<string>; bounded: boolean; folded: boolean; dropped: null; verb: number };
export const NONE: Facts = { roles: {}, inferred: new Set(), bounded: false, folded: false, dropped: null, verb: 0 };
export const named = (): string[] => [];
export const incoherent = (): string | undefined => undefined;
export const scanned = (): Facts => NONE;
export const step = (): Facts => NONE;
export const report = (): object => ({ roles: {}, inferred: [], dropped: [] });
`;

async function core(at: string): Promise<number> {
  const bundle = await build({ entryPoints: [join(at, "src/index.ts")], bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral", write: false, logLevel: "silent" });
  return gzipBytes(bundle.outputFiles[0]!.contents);
}

const dir = mkdtempSync(join(tmpdir(), "chdf-a7-size-"));
try {
  for (const part of ["src", "spec"]) cpSync(join(root, part), join(dir, part), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  const whole = await core(root);
  writeFileSync(join(dir, "src/roles.ts"), EMPTY);
  const without = await core(dir);
  console.log(`core:                        ${whole} B gzip`);
  console.log(`core, src/roles.ts emptied:  ${without} B gzip`);
  console.log(`the rules of src/roles.ts:   ${whole - without} B gzip`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
