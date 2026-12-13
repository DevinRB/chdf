// CLI wrapper for `guide()` from `chdf/guide` (spec §3.2) and bundle-size
// reporting for open question O-19.
//
// Usage: node tools/guide.ts            print guide()
//        node tools/guide.ts --size     measure guide text and bundle sizes (decision 0022)

import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { guide, help, searchDocs } from "../src/guide.ts";
import { ENTRY_POINTS, bundleEntry, guideTypesTrimPlugin, gzipBytes, wkGeoJsonStubPlugin } from "./budgets.ts";

export interface GuideSize {
  /** UTF-16 code units (`guide().length`). */
  readonly chars: number;
  /** Rough token estimate at 4 chars/token (no tokenizer invoked). */
  readonly tokens: number;
  /** Gzipped UTF-8 byte length of the guide text alone. */
  readonly gzip: number;
  /** Gzipped bundle size of `chdf/guide` (`guide.gzip` in BUDGETS.md). */
  readonly entry: number;
  /** Gzipped bundle size of `chdf` core (`core.gzip` in BUDGETS.md). */
  readonly core: number;
  /** Gzipped bundle size when importing both `chdf` and `chdf/guide`. */
  readonly both: number;
  /** Files under spec/data/ bundled into `chdf` core (from esbuild metafile). */
  readonly coreData: readonly string[];
  /** Files under spec/data/ bundled into `chdf/guide` (from esbuild metafile). */
  readonly entryData: readonly string[];
}

const root = new URL("../", import.meta.url).pathname;
const data = (inputs: Readonly<Record<string, { readonly bytesInOutput: number }>>): string[] =>
  Object.entries(inputs).filter(([path, { bytesInOutput }]) => path.startsWith("spec/data/") && bytesInOutput > 0).map(([path]) => path.slice("spec/data/".length)).sort();

export async function guideSize(): Promise<GuideSize> {
  const text = guide();
  const [core, entry] = await Promise.all([bundleEntry("core"), bundleEntry("guide")]);
  const both = await build({ stdin: { contents: `export * from "./${ENTRY_POINTS.core}";\nexport * from "./${ENTRY_POINTS.guide}";`, resolveDir: root, loader: "ts" }, bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral", mainFields: ["module", "main"], plugins: [wkGeoJsonStubPlugin, guideTypesTrimPlugin], write: false, logLevel: "silent" });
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
  const args = process.argv.slice(2);
  if (args.includes("--size")) {
    const size = await guideSize();
    console.log(`guide text: ${size.chars} chars (~${size.tokens} tokens at 4 chars/token), ${size.gzip} B gzip`);
    console.log(`chdf/guide: ${size.entry} B gzip (bundles: ${size.entryData.join(", ")})`);
    console.log(`chdf core:  ${size.core} B gzip (bundles: ${size.coreData.join(", ")}; 0 B guide overhead)`);
    console.log(`combined:   ${size.both} B gzip (+${size.both - size.core} B when importing chdf/guide alongside chdf)`);
  } else {
    await import("../src/guide-packs.ts");
    const searchIdx = args.indexOf("--search");
    if (searchIdx >= 0) {
      const q = args[searchIdx + 1] ?? "";
      const hits = searchDocs(q);
      console.log(hits.length ? hits.map((h) => `${h.name} (${h.category}) — ${h.summary}`).join("\n") : `No chdf functions matched "${q}".`);
    } else if (args[0]) {
      console.log(help(args[0]));
    } else {
      process.stdout.write(guide());
    }
  }
}
