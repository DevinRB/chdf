// Decoder sizes: each entry bundled and minified by esbuild exactly as the
// repository's `size` gate does it (tools/gates.ts), then gzip. Writes results/sizes.json.

import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const here = new URL(".", import.meta.url).pathname;

const ENTRIES = {
  "rowbinary (this experiment)": `export { decodeRowBinary } from "./rowbinary.mjs";`,
  "json columns (this experiment)": `export { parseJson, jsonColumns } from "./json.mjs";`,
  "batched strings (this experiment)": `export { stringsFromOffsets, stringsFromPairs } from "./strings.mjs";`,
  "arrow framing walk (this experiment)": `export { walkArrowStream } from "./arrow-frame.mjs";`,
  "flechette, tableFromIPC only": `export { tableFromIPC } from "@uwdata/flechette";`,
  "flechette, tableFromIPC + framing walk": `export { tableFromIPC } from "@uwdata/flechette"; export { walkArrowStream } from "./arrow-frame.mjs";`,
  "flechette, whole package": `export * from "@uwdata/flechette";`,
  "apache-arrow, tableFromIPC only": `export { tableFromIPC } from "apache-arrow";`,
  "apache-arrow, whole package": `export * from "apache-arrow";`,
};

const version = (name) => JSON.parse(readFileSync(`${here}node_modules/${name}/package.json`, "utf8")).version;
const out = { method: "esbuild bundle, minify, format esm, target es2022, platform neutral; gzipSync default level; as tools/gates.ts", versions: { esbuild: (await import("esbuild")).version, "@uwdata/flechette": version("@uwdata/flechette"), "apache-arrow": version("apache-arrow") }, entries: {} };

for (const [name, contents] of Object.entries(ENTRIES)) {
  const bundle = await build({ stdin: { contents, resolveDir: here, loader: "js" }, bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral", mainFields: ["module", "main"], write: false, logLevel: "silent" });
  const code = bundle.outputFiles[0].contents;
  out.entries[name] = { minified: code.length, gzip: gzipSync(code).length };
  console.log(`${name}: ${code.length} minified, ${out.entries[name].gzip} gzip`);
}

mkdirSync(`${here}results/`, { recursive: true });
writeFileSync(`${here}results/sizes.json`, JSON.stringify(out, null, 2) + "\n");
