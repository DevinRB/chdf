// `chdf guide` until the command exists (spec §3.2, milestone M4): prints what
// `guide()` of the entry point `chdf/guide` returns, and measures it for open
// question O-19.
//
// usage: node tools/guide.ts            the guide
//        node tools/guide.ts --size     its size, and what it costs whom (decision 0022)

import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { guide } from "../src/guide.ts";
import { ENTRY_POINTS, bundleEntry, gzipBytes } from "./budgets.ts";

export interface GuideSize {
  /** UTF-16 code units, as `guide().length`. */
  readonly chars: number;
  /** An estimate at four characters a token. No tokenizer is run. */
  readonly tokens: number;
  /** The text alone, gzipped as UTF-8. */
  readonly gzip: number;
  /** The entry point `chdf/guide` as the `size` gate bundles it, gzipped: `guide.gzip` in BUDGETS.md. */
  readonly entry: number;
  /** The core entry point, `chdf`, bundled the same way: `core.gzip` in BUDGETS.md. */
  readonly core: number;
  /** One bundle for an importer of both entry points. */
  readonly both: number;
  /** The files under spec/data/ that the core bundle carries, from the bundler's own account. */
  readonly coreData: readonly string[];
  /** The same for `chdf/guide`. */
  readonly entryData: readonly string[];
}

const root = new URL("../", import.meta.url).pathname;
const data = (inputs: Readonly<Record<string, { readonly bytesInOutput: number }>>): string[] =>
  Object.entries(inputs).filter(([path, { bytesInOutput }]) => path.startsWith("spec/data/") && bytesInOutput > 0).map(([path]) => path.slice("spec/data/".length)).sort();

export async function guideSize(): Promise<GuideSize> {
  const text = guide();
  const [core, entry] = await Promise.all([bundleEntry("core"), bundleEntry("guide")]);
  const both = await build({ stdin: { contents: `export * from "./${ENTRY_POINTS.core}";\nexport { guide } from "./${ENTRY_POINTS.guide}";`, resolveDir: root, loader: "ts" }, bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral", write: false, logLevel: "silent" });
  return {
    chars: text.length,
    tokens: Math.round(text.length / 4),
    gzip: gzipSync(text).length,
    entry: gzipBytes(entry.code),
    core: gzipBytes(core.code),
    both: gzipBytes(both.outputFiles[0]!.contents),
    coreData: data(Object.values(core.metafile.outputs)[0]!.inputs),
    entryData: data(Object.values(entry.metafile.outputs)[0]!.inputs),
  };
}

if (import.meta.main) {
  if (process.argv.includes("--size")) {
    const size = await guideSize();
    console.log(`guide:      ${size.chars} characters, about ${size.tokens} tokens at four characters a token, ${size.gzip} bytes gzip`);
    console.log(`chdf/guide: ${size.entry} bytes gzip, carrying ${size.entryData.join(", ")}`);
    console.log(`chdf:       ${size.core} bytes gzip, carrying ${size.coreData.join(", ")}: the guide costs it nothing`);
    console.log(`both:       ${size.both} bytes gzip in one bundle: importing chdf/guide beside chdf costs ${size.both - size.core}`);
  } else {
    process.stdout.write(guide());
  }
}
