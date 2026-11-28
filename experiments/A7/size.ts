// Experiment A7: what roles, and evidence, cost the core entry point.
//
// The core is bundled as the `size` gate bundles it (tools/budgets.ts), once as it is and once with the body of a file
// taken out: replaced by one that exports the same names and does nothing. The difference is what its rules cost. What
// carries them (on a frame, through pass 1) stays in both bundles, and is the growth of the core less this.
//
//   node experiments/A7/size.ts      prints the core, and the core with src/roles.ts and with src/evidence.ts emptied
//
// Nothing in the working tree is changed: the copy is made under the system's temporary directory.

import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { gzipBytes } from "../../tools/budgets.ts";

const root = new URL("../../", import.meta.url).pathname;

/** Each file with nothing in it: its exports, each the least that type-checks and runs. */
const EMPTY: Readonly<Record<string, string>> = {
  "src/roles.ts": `
export type Facts = { roles: object; inferred: ReadonlySet<string>; bounded: boolean; folded: boolean; dropped: null; verb: number };
export const NONE: Facts = { roles: {}, inferred: new Set(), bounded: false, folded: false, dropped: null, verb: 0 };
export const named = (): string[] => [];
export const incoherent = (): string | undefined => undefined;
export const scanned = (): Facts => NONE;
export const step = (): Facts => NONE;
export const report = (): object => ({ roles: {}, inferred: [], dropped: [] });
`,
  "src/evidence.ts": `
export type Proof = { unique: never[]; laws: { pending?: true; law: { kind: string } }[]; entries: never[]; refused: Error | undefined; before?: Proof };
export const NO_PROOF: Proof = { unique: [], laws: [], entries: [], refused: undefined };
export const prove = (): Proof => NO_PROOF;
export const ledgerOf = (): object => ({ laws: [], entries: [] });
`,
};

async function core(at: string): Promise<number> {
  const bundle = await build({ entryPoints: [join(at, "src/index.ts")], bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral", write: false, logLevel: "silent" });
  return gzipBytes(bundle.outputFiles[0]!.contents);
}

const dir = mkdtempSync(join(tmpdir(), "chdf-a7-size-"));
try {
  for (const part of ["src", "spec"]) cpSync(join(root, part), join(dir, part), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  const whole = await core(root);
  console.log(`core:  ${whole} B gzip`);
  for (const [file, empty] of Object.entries(EMPTY)) {
    cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, file), empty);
    const without = await core(dir);
    console.log(`${file} emptied: ${without} B gzip, so its rules are ${whole - without} B`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
