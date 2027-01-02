// Build script for the chdf interactive playground SPA (`demo/dist/`).
//
// Works both at root (`/`) and under a GitHub Pages subpath (`/chdf/`) via relative `./` URLs.
//
// Usage:
//   node demo/build.ts               build demo/dist/ (static SPA + Monaco workers + generated-libs.ts)
//   node demo/build.ts --standalone  also emit self-contained demo/dist/standalone.html
//   node demo/build.ts --skip-dist   reuse existing dist/*.d.ts even if source files have newer mtimes

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { build, type Plugin } from "esbuild";
import { buildDist } from "../tools/build.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DEMO = import.meta.dirname;
const DIST = resolve(ROOT, "dist");
const DEMO_SRC = resolve(DEMO, "src");
const DEMO_DIST = resolve(DEMO, "dist");
const DEMO_ASSETS = resolve(DEMO_DIST, "assets");
const MONACO_VS = resolve(DEMO, "node_modules/monaco-editor/esm/vs");

interface SubpathsManifestEntry {
  readonly subpath: string;
  readonly src: string;
  readonly distDts: string;
  readonly demo: boolean;
  readonly demoAliases?: readonly string[];
}

const SUBPATHS_MANIFEST = (
  JSON.parse(readFileSync(resolve(ROOT, "spec/data/subpaths.json"), "utf8")) as {
    readonly subpaths: readonly SubpathsManifestEntry[];
  }
).subpaths;

const CHDF_ENTRY_MAP: Readonly<Record<string, string>> = Object.fromEntries(
  SUBPATHS_MANIFEST.filter((sp) => sp.demo).flatMap((sp) => {
    const bareKey = sp.subpath === "." ? "chdf" : `chdf/${sp.subpath.slice(2)}`;
    const absSrc = resolve(ROOT, sp.src);
    const pairs: [string, string][] = [[bareKey, absSrc]];
    for (const alias of sp.demoAliases ?? []) pairs.push([alias, absSrc]);
    return pairs;
  }),
);

/** Resolve bare `"chdf"` / `"chdf/*"` imports directly to `src/` so every import shares one singleton graph. */
const chdfAliasPlugin: Plugin = {
  name: "chdf-src-alias",
  setup(b) {
    const compressPath = resolve(ROOT, "src/compress.ts");
    const errorsPath = resolve(ROOT, "src/errors.ts");
    b.onResolve({ filter: /^chdf(?:\/.*)?$/ }, (args) => {
      const target = CHDF_ENTRY_MAP[args.path];
      return target ? { path: target } : null;
    });
    b.onResolve({ filter: /^hyparquet$/ }, () => ({
      path: resolve(ROOT, "node_modules/hyparquet/src/index.js"),
    }));
    b.onResolve({ filter: /^hyparquet-writer$/ }, () => ({
      path: resolve(ROOT, "node_modules/hyparquet-writer/src/index.js"),
    }));
    b.onResolve({ filter: /^hyparquet-compressors$/ }, () => ({
      path: "pure-ts",
      namespace: "chdf-edge-codecs",
    }));
    b.onLoad({ filter: /.*/, namespace: "chdf-edge-codecs" }, () => ({
      resolveDir: resolve(ROOT, "src"),
      loader: "js",
      contents: [
        `import { decodeLz4Block, decodeLz4Hadoop, decodeZstd, gunzipSync, inflateAvroDeflate } from ${JSON.stringify(compressPath)};`,
        `import { fail } from ${JSON.stringify(errorsPath)};`,
        `export const decompressZstd = (input, outputLength) => decodeZstd(input, outputLength);`,
        `export const decompressLz4 = (input, outputLength) => decodeLz4Hadoop(input, outputLength);`,
        `export const decompressLz4Raw = (input, outputLength) => decodeLz4Block(input, outputLength);`,
        `export const decompressGzip = (input, outputLength) => gunzipSync(input, outputLength !== undefined ? { maxOutputBytes: outputLength } : undefined);`,
        `export const decompressBrotli = () => fail("E-CAPABILITY", "BROTLI decompression is unavailable in the pure-JS edge bundle; escalate to ClickHouse via adaptiveExecute().");`,
        `export const decompressSnappy = () => fail("E-CAPABILITY", "Use hyparquet built-in pure-JS SNAPPY instead of Wasm hysnappy.");`,
        `export const gunzip = (input) => inflateAvroDeflate(input);`,
        `export const compressors = Object.freeze({ ZSTD: decompressZstd, LZ4_RAW: decompressLz4Raw, LZ4: decompressLz4, GZIP: decompressGzip, BROTLI: decompressBrotli });`,
      ].join("\n"),
    }));
  },
};

/** Rewrite relative `"./*.js"` / `"../*.js"` specifiers so Monaco resolves `.d.ts` under any ModuleResolutionKind. */
function normalizeDtsImports(content: string): string {
  return content.replace(/(from\s+["'])(\.\.?\/[A-Za-z0-9_./-]+)\.js(["'])/g, "$1$2$3");
}

function generateExtraLibs(): { readonly outPath: string; readonly count: number; readonly bytes: number } {
  const entries: readonly (readonly [uri: string, srcPath: string])[] = [
    ["file:///node_modules/chdf/contracts.d.ts", resolve(DIST, "contracts.d.ts")],
    ...SUBPATHS_MANIFEST.filter((sp) => sp.demo).map((sp) => {
      const rel = sp.distDts.replace(/^dist\//, "");
      return [`file:///node_modules/chdf/${rel}`, resolve(DIST, rel)] as const;
    }),
    ["file:///playground.catalog.d.ts", resolve(DEMO, "catalog/playground.catalog.d.ts")],
  ];

  const libs: Record<string, string> = {};
  for (const [uri, srcPath] of entries) {
    if (!existsSync(srcPath)) {
      throw new Error(`Missing declaration file for Monaco extraLibs: ${srcPath}`);
    }
    const raw = readFileSync(srcPath, "utf8");
    libs[uri] = uri.endsWith("/contracts.d.ts") || uri.endsWith("/playground.catalog.d.ts") ? raw : normalizeDtsImports(raw);
  }

  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as { readonly version?: string };
  const chdfVersion = `v${pkg.version ?? "0.0.0"}`;
  let sealedGzipKb = "29.0 kB";
  const budgetsPath = resolve(ROOT, "BUDGETS.md");
  if (existsSync(budgetsPath)) {
    const budgetsText = readFileSync(budgetsPath, "utf8");
    const m = /\|\s*`sealed\.gzip`\s*\|\s*([\d\s]+)\s*B\s*\|/.exec(budgetsText);
    if (m) {
      const bytes = Number(m[1]!.replace(/\s+/g, ""));
      if (Number.isFinite(bytes) && bytes > 0) {
        sealedGzipKb = `${(bytes / 1000).toFixed(1)} kB`;
      }
    }
  }

  const outPath = resolve(DEMO_SRC, "generated-libs.ts");
  mkdirSync(dirname(outPath), { recursive: true });
  const source = [
    "// Auto-generated by demo/build.ts — do not edit.",
    "// Virtual file map fed to monaco.languages.typescript.typescriptDefaults.addExtraLib().",
    "",
    `export const CHDF_PKG_VERSION = ${JSON.stringify(chdfVersion)};`,
    `export const CHDF_SEALED_GZIP_KB = ${JSON.stringify(sealedGzipKb)};`,
    "",
    `export const EXTRA_LIBS: Readonly<Record<string, string>> = Object.freeze(${JSON.stringify(libs, null, 2)});`,
    "",
  ].join("\n");
  writeFileSync(outPath, source, "utf8");
  return { outPath, count: Object.keys(libs).length, bytes: Buffer.byteLength(source, "utf8") };
}

async function bundleWorkers(): Promise<readonly { readonly name: string; readonly bytes: number }[]> {
  mkdirSync(DEMO_ASSETS, { recursive: true });
  const workers = [
    { name: "editor.worker.js", entry: resolve(MONACO_VS, "editor/editor.worker.js") },
    { name: "ts.worker.js", entry: resolve(MONACO_VS, "language/typescript/ts.worker.js") },
  ] as const;

  for (const w of workers) {
    if (!existsSync(w.entry)) {
      throw new Error(`Monaco worker entry not found: ${w.entry}. Run "npm --prefix demo install".`);
    }
  }

  await Promise.all(
    workers.map((w) =>
      build({
        entryPoints: [w.entry],
        outfile: resolve(DEMO_ASSETS, w.name),
        bundle: true,
        format: "iife",
        minify: true,
        target: "es2022",
        platform: "browser",
        logLevel: "warning",
      }),
    ),
  );

  return workers.map((w) => ({
    name: w.name,
    bytes: statSync(resolve(DEMO_ASSETS, w.name)).size,
  }));
}

/**
 * Pure helper that inlines compiled CSS, JS, and Monaco workers into `index.html`
 * for `demo/dist/standalone.html`. Escapes closing `</script` and `</style` tags
 * and uses callback replacements so `$&`, `` $` ``, `$'`, and `$$` tokens inside
 * minified bundles or worker scripts are preserved verbatim.
 */
export function inlineStandaloneHtml(
  indexHtml: string,
  cssOut: string,
  jsOut: string,
  tsWorker: string,
  editorWorker: string,
): string {
  const escapeScript = (code: string): string => code.replace(/<\/script/gi, "<\\/script");
  const escapeStyle = (code: string): string => code.replace(/<\/style/gi, "<\\/style");

  const safeCss = escapeStyle(cssOut);
  const safeJs = escapeScript(jsOut);
  const safeTsWorker = escapeScript(JSON.stringify(tsWorker));
  const safeEdWorker = escapeScript(JSON.stringify(editorWorker));

  const workerShim = `
<script>
(() => {
  const mk = (src) => new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
  const tsSrc = ${safeTsWorker};
  const edSrc = ${safeEdWorker};
  self.MonacoEnvironment = {
    getWorker(_id, label) {
      return mk(label === "typescript" || label === "javascript" ? tsSrc : edSrc);
    }
  };
})();
</script>`.trim();

  let html = indexHtml;
  html = html.replace(
    /<link\s+[^>]*href=["']\.?\/?assets\/app\.css["'][^>]*>/i,
    () => `<style>\n${safeCss}\n</style>`,
  );
  html = html.replace(
    /<script\s+[^>]*src=["']\.?\/?assets\/app\.js["'][^>]*>\s*<\/script>/i,
    () => `${workerShim}\n<script type="module">\n${safeJs}\n</script>`,
  );
  return html;
}

async function emitStandaloneHtml(): Promise<{ readonly outPath: string; readonly bytes: number }> {
  const indexHtmlPath = resolve(DEMO_SRC, "index.html");
  const appEntry = resolve(DEMO_SRC, "app.ts");
  const res = await build({
    entryPoints: [appEntry],
    bundle: true,
    write: false,
    format: "esm",
    minify: true,
    target: "es2022",
    platform: "browser",
    outfile: resolve(DEMO_ASSETS, "app.js"),
    loader: { ".ttf": "dataurl", ".woff2": "dataurl" },
    plugins: [chdfAliasPlugin],
    logLevel: "warning",
  });
  const jsOut = res.outputFiles.find((f) => f.path.endsWith(".js"))?.text ?? "";
  const cssOut = res.outputFiles.find((f) => f.path.endsWith(".css"))?.text ?? "";
  const editorWorker = readFileSync(resolve(DEMO_ASSETS, "editor.worker.js"), "utf8");
  const tsWorker = readFileSync(resolve(DEMO_ASSETS, "ts.worker.js"), "utf8");

  const html = inlineStandaloneHtml(readFileSync(indexHtmlPath, "utf8"), cssOut, jsOut, tsWorker, editorWorker);
  const outPath = resolve(DEMO_DIST, "standalone.html");
  writeFileSync(outPath, html, "utf8");
  return { outPath, bytes: Buffer.byteLength(html, "utf8") };
}

const REQUIRED_DIST_DTS: readonly string[] = [
  "contracts.d.ts",
  ...SUBPATHS_MANIFEST.filter((sp) => sp.demo).map((sp) => sp.distDts.replace(/^dist\//, "")),
];

function collectFilesRecursive(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) collectFilesRecursive(abs, out);
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

/**
 * Returns a human-readable reason if any required `dist/*.d.ts` is missing or older than
 * `src/**`, `spec/contracts.ts`, `tools/build.ts`, `package.json`, or `BUDGETS.md`.
 */
export function findStaleDistReason(rootDir = ROOT, distDir = DIST): string | null {
  let oldestDist: { readonly rel: string; readonly mtimeMs: number } | undefined;
  for (const rel of REQUIRED_DIST_DTS) {
    const abs = resolve(distDir, rel);
    if (!existsSync(abs)) return `dist/ declarations missing (${rel})`;
    const mtimeMs = statSync(abs).mtimeMs;
    if (!oldestDist || mtimeMs < oldestDist.mtimeMs) {
      oldestDist = { rel: `dist/${rel}`, mtimeMs };
    }
  }
  if (!oldestDist) return "dist/ declarations missing";

  const inputs: string[] = [
    ...collectFilesRecursive(resolve(rootDir, "src")),
    resolve(rootDir, "spec/contracts.ts"),
    resolve(rootDir, "tools/build.ts"),
    resolve(rootDir, "package.json"),
    resolve(rootDir, "BUDGETS.md"),
  ];
  let latestInput: { readonly rel: string; readonly mtimeMs: number } | undefined;
  for (const abs of inputs) {
    if (!existsSync(abs)) continue;
    const mtimeMs = statSync(abs).mtimeMs;
    if (!latestInput || mtimeMs > latestInput.mtimeMs) {
      latestInput = { rel: relative(rootDir, abs).replaceAll("\\", "/"), mtimeMs };
    }
  }
  if (latestInput && latestInput.mtimeMs > oldestDist.mtimeMs) {
    return `dist/ declarations stale (${latestInput.rel} is newer than ${oldestDist.rel})`;
  }
  return null;
}

export async function buildDemo(options: { readonly standalone?: boolean; readonly skipDist?: boolean } = {}): Promise<{
  readonly libs: { readonly outPath: string; readonly count: number; readonly bytes: number };
  readonly workers: readonly { readonly name: string; readonly bytes: number }[];
  readonly appBundled: boolean;
  readonly standalone?: { readonly outPath: string; readonly bytes: number };
}> {
  // Step A: Ensure dist/*.d.ts declarations exist and are fresher than src/**, spec/contracts.ts, and BUDGETS.md.
  const missingDts = REQUIRED_DIST_DTS.find((rel) => !existsSync(resolve(DIST, rel)));
  if (missingDts) {
    console.log(`dist/ declarations missing (${missingDts}) — running tools/build.ts ...`);
    await buildDist();
  } else if (!options.skipDist) {
    const staleReason = findStaleDistReason();
    if (staleReason) {
      console.log(`${staleReason} — running tools/build.ts ...`);
      await buildDist();
    }
  }

  // Step B: Generate demo/src/generated-libs.ts for Monaco TypeScript IntelliSense.
  const libs = generateExtraLibs();
  console.log(`Generated demo/src/generated-libs.ts (${libs.count} virtual .d.ts files, ${(libs.bytes / 1024).toFixed(1)} kB)`);

  // Step C: Bundle Monaco web workers into demo/dist/assets/.
  const workers = await bundleWorkers();
  for (const w of workers) {
    console.log(`Bundled demo/dist/assets/${w.name} (${(w.bytes / 1024).toFixed(1)} kB)`);
  }

  // Step D / E: Bundle demo/src/app.ts + copy demo/src/index.html if present.
  const appEntry = resolve(DEMO_SRC, "app.ts");
  const indexHtml = resolve(DEMO_SRC, "index.html");
  let appBundled = false;
  let standaloneResult: { readonly outPath: string; readonly bytes: number } | undefined;

  if (existsSync(appEntry)) {
    const result = await build({
      entryPoints: [appEntry],
      outfile: resolve(DEMO_ASSETS, "app.js"),
      bundle: true,
      format: "esm",
      minify: true,
      sourcemap: true,
      target: "es2022",
      platform: "browser",
      loader: { ".ttf": "file", ".woff2": "file" },
      assetNames: "[name]",
      // CSS is emitted at demo/dist/assets/app.css beside fonts in demo/dist/assets/,
      // so "./" emits url("./codicon.ttf") which resolves cleanly at both "/" and "/chdf/".
      publicPath: "./",
      plugins: [chdfAliasPlugin],
      metafile: true,
      logLevel: "warning",
    });
    appBundled = true;
    for (const [outFile, meta] of Object.entries(result.metafile.outputs)) {
      if (outFile.endsWith(".map")) continue;
      console.log(`Bundled ${outFile} (${(meta.bytes / 1024).toFixed(1)} kB)`);
    }
    if (existsSync(indexHtml)) {
      copyFileSync(indexHtml, resolve(DEMO_DIST, "index.html"));
      console.log("Copied demo/src/index.html -> demo/dist/index.html");
    }
    if (options.standalone && existsSync(indexHtml)) {
      standaloneResult = await emitStandaloneHtml();
      console.log(`Emitted demo/dist/standalone.html (${(standaloneResult.bytes / 1024 / 1024).toFixed(2)} MB)`);
    }
  } else {
    console.log("Skipping app bundle (demo/src/app.ts not present yet); generated-libs.ts and Monaco workers are ready.");
  }

  return { libs, workers, appBundled, ...(standaloneResult ? { standalone: standaloneResult } : {}) };
}

if (import.meta.main) {
  const t0 = performance.now();
  const standalone = process.argv.includes("--standalone");
  const skipDist = process.argv.includes("--skip-dist");
  await buildDemo({ standalone, skipDist });
  console.log(`demo:build finished in ${Math.round(performance.now() - t0)} ms.`);
}
