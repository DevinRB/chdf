// `chdf guide` until the command exists (spec §3.2, milestone M4): prints what
// `guide()` returns, and measures it for open question O-19.
//
// usage: node tools/guide.ts            the guide
//        node tools/guide.ts --size     its size, and what it costs the core entry point

import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import * as chdf from "../src/index.ts";

export interface GuideSize {
  /** UTF-16 code units, as `guide().length`. */
  readonly chars: number;
  /** An estimate at four characters a token. No tokenizer is run. */
  readonly tokens: number;
  /** The text alone, gzipped as UTF-8. */
  readonly gzip: number;
  /** The core entry point as the `size` gate bundles it, gzipped. */
  readonly core: number;
  /** The same bundle for an importer of everything but `guide`. */
  readonly coreWithoutGuide: number;
}

const root = new URL("../", import.meta.url).pathname;

async function bundled(entry: string): Promise<number> {
  const bundle = await build({ stdin: { contents: entry, resolveDir: root, loader: "ts" }, bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral", write: false, logLevel: "silent" });
  return gzipSync(bundle.outputFiles[0]!.contents).length;
}

export async function guideSize(): Promise<GuideSize> {
  const text = chdf.guide();
  const others = Object.keys(chdf).filter((name) => name !== "guide");
  return {
    chars: text.length,
    tokens: Math.round(text.length / 4),
    gzip: gzipSync(text).length,
    core: await bundled(`export * from "./src/index.ts";`),
    coreWithoutGuide: await bundled(`export { ${others.join(", ")} } from "./src/index.ts";`),
  };
}

if (import.meta.main) {
  if (process.argv.includes("--size")) {
    const size = await guideSize();
    console.log(`guide: ${size.chars} characters, about ${size.tokens} tokens at four characters a token, ${size.gzip} bytes gzip`);
    console.log(`core:  ${size.core} bytes gzip with guide(), ${size.coreWithoutGuide} for an importer that leaves it out: it costs ${size.core - size.coreWithoutGuide}`);
  } else {
    process.stdout.write(chdf.guide());
  }
}
