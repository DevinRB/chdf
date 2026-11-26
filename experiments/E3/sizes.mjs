// E3: how much code each check is. Bundled and minified by esbuild as the repository's
// `size` gate does it (tools/gates.ts), then gzip, as experiments/E2/sizes.mjs did.
// The checks are experiment code that leans on Node's Buffer for latin1 and base64; a
// browser build would use TextDecoder and atob. Read the figures to the nearest 0.1 kB.
//
//   node experiments/E3/sizes.mjs        # writes results/sizes.json

import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { save } from "../lib/ch.mjs";

const here = new URL(".", import.meta.url).pathname;
const ENTRIES = {
  "the exception block, by tag and by structure (step 3)": `export { findBlock } from "./detect.mjs";`,
  "the Arrow framing walk (step 4; E2's)": `export { walkArrowStream } from "../E2/arrow-frame.mjs";`,
  "the Arrow framing walk and a row count from it": `export { walkArrowStream } from "../E2/arrow-frame.mjs"; export { arrowRows } from "./detect.mjs";`,
  "framed packets: split, base64, exception, terminal progress": `export { unframe } from "./detect.mjs";`,
};
const out = { method: "esbuild bundle, minify, format esm, target es2022, platform neutral; gzipSync default level; as tools/gates.ts", entries: {} };
for (const [name, contents] of Object.entries(ENTRIES)) {
  const bundle = await build({ stdin: { contents, resolveDir: here, loader: "js" }, bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral", write: false, logLevel: "silent" });
  const code = bundle.outputFiles[0].contents;
  out.entries[name] = { minified: code.length, gzip: gzipSync(code).length };
  console.log(`${name}: ${code.length} minified, ${out.entries[name].gzip} gzip`);
}
save(`${here}results/sizes.json`, out);
