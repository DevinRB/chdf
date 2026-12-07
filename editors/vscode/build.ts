// Build script for the zero-config VS Code / OpenVSX companion extension (`editors/vscode/`, #368).
//
// Outputs:
// - `editors/vscode/dist/extension.cjs`: bundled CommonJS extension host entry point
// - `editors/vscode/node_modules/chdf-ts-plugin/{package.json,index.cjs}`: bundled tsserver plugin
//   copied from `dist/ts-plugin.cjs` so the `.vsix` activates zero-config on VS Code's bundled TS.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";
import { buildDist } from "../../tools/build.ts";

const EXT_ROOT = import.meta.dirname;
const REPO_ROOT = resolve(EXT_ROOT, "../..");
const EXT_DIST = resolve(EXT_ROOT, "dist");
const PLUGIN_STAGE = resolve(EXT_ROOT, "node_modules/chdf-ts-plugin");

export async function buildVscodeExtension(): Promise<{
  readonly extensionPath: string;
  readonly pluginPath: string;
  readonly version: string;
}> {
  const tsPluginSrc = resolve(REPO_ROOT, "dist/ts-plugin.cjs");
  if (!existsSync(tsPluginSrc)) {
    await buildDist();
  }

  const extPkg = JSON.parse(readFileSync(resolve(EXT_ROOT, "package.json"), "utf8")) as { readonly version: string };
  const version = extPkg.version;

  mkdirSync(EXT_DIST, { recursive: true });
  const extensionPath = resolve(EXT_DIST, "extension.cjs");
  await build({
    entryPoints: [resolve(EXT_ROOT, "src/extension.ts")],
    outfile: extensionPath,
    bundle: true,
    format: "cjs",
    target: "node20",
    platform: "node",
    external: ["vscode", "node:*"],
    sourcemap: true,
    logLevel: "warning",
  });

  // Stage Apache-2.0 attribution files from repository root for VSIX packaging.
  for (const file of ["LICENSE", "NOTICE"]) {
    const src = resolve(REPO_ROOT, file);
    if (existsSync(src)) copyFileSync(src, resolve(EXT_ROOT, file));
  }

  // Stage bundled tsserver plugin (`contributes.typescriptServerPlugins` -> `"chdf-ts-plugin"`).
  mkdirSync(PLUGIN_STAGE, { recursive: true });
  const pluginPath = resolve(PLUGIN_STAGE, "index.cjs");
  copyFileSync(tsPluginSrc, pluginPath);
  writeFileSync(
    resolve(PLUGIN_STAGE, "package.json"),
    `${JSON.stringify({ name: "chdf-ts-plugin", version, main: "./index.cjs" }, null, 2)}\n`,
    "utf8",
  );

  return { extensionPath, pluginPath, version };
}

if (import.meta.main) {
  const t0 = performance.now();
  const out = await buildVscodeExtension();
  console.log(`Built VS Code extension in ${Math.round(performance.now() - t0)} ms (${out.extensionPath}, ${out.pluginPath}).`);
}
