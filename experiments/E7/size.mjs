// E7: what each candidate adds to a bundle. Each is bundled alone, minified with
// the settings of the `size` gate, and gzipped. Writes results/size.json.
// Run: node experiments/E7/size.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { candidates } from "./candidates.mjs";

const here = new URL(".", import.meta.url).pathname;
const sizes = {};
for (const name of Object.keys(candidates)) {
  const bundle = await build({
    stdin: { contents: `export { ${name} } from "./candidates.mjs";`, resolveDir: here },
    bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral", write: false, logLevel: "silent",
  });
  const code = bundle.outputFiles[0].contents;
  sizes[name] = { minified: code.length, gzip: gzipSync(code).length };
}
mkdirSync(`${here}results`, { recursive: true });
writeFileSync(`${here}results/size.json`, `${JSON.stringify(sizes, null, 1)}\n`);
console.log(JSON.stringify(sizes));
