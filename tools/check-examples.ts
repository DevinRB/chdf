import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLES_DIR = join(ROOT, "examples");

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && /\.(ts|mts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function collectOfflineRunnableExamples(): string[] {
  const objectStorageDir = join(EXAMPLES_DIR, "object-storage");
  const out: string[] = [];
  if (existsSync(objectStorageDir)) {
    for (const entry of readdirSync(objectStorageDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        out.push(join(objectStorageDir, entry.name));
      }
    }
  }
  const runnableFiles = [
    "arrow-python/export-arrow.ts",
    "audience-and-mcp-apps/index.ts",
    "chdb-parquet/index.ts",
    "ddl-and-writes/index.ts",
    "edge-lakehouse-parquet/index.ts",
    "geo-spatial/index.ts",
    "grafana-and-dbt/mv-synthesis.ts",
    "mcp-analytics-agent/index.ts",
    "node-quickstart/index.ts",
    "react-sealed-cursors/index.ts",
    "receipts-and-incremental/index.ts",
  ];
  for (const rel of runnableFiles) {
    const full = join(EXAMPLES_DIR, rel);
    if (existsSync(full)) {
      out.push(full);
    }
  }
  return out.sort();
}

function writeChdfLoader(workDir: string): string {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    readonly exports?: Readonly<Record<string, { readonly import?: string; readonly default?: string } | string>>;
  };
  const map: Record<string, string> = {};
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    const entry = typeof target === "string" ? target : target.import ?? target.default;
    if (!entry) continue;
    const spec = subpath === "." ? "@chdf/chdf" : `@chdf/chdf/${subpath.slice(2)}`;
    const abs = resolve(ROOT, entry);
    if (!existsSync(abs)) {
      throw new Error(`check-examples: missing built export ${abs} for ${spec}. Run "npm run build" first.`);
    }
    map[spec] = pathToFileURL(abs).href;
  }

  mkdirSync(workDir, { recursive: true });
  const hooksPath = join(workDir, "chdf-loader-hooks.mjs");
  const registerPath = join(workDir, "chdf-loader-register.mjs");
  writeFileSync(
    hooksPath,
    [
      `const EXPORTS = ${JSON.stringify(map)};`,
      `export async function resolve(specifier, context, nextResolve) {`,
      `  const mapped = EXPORTS[specifier];`,
      `  if (mapped) return { url: mapped, shortCircuit: true };`,
      `  return nextResolve(specifier, context);`,
      `}`,
      ``,
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    registerPath,
    `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(hooksPath).href)});\n`,
    "utf8",
  );
  return registerPath;
}

export function checkExamples(): {
  readonly files: readonly string[];
  readonly executed: readonly string[];
  readonly elapsedMs: number;
} {
  const t0 = performance.now();
  const files = collectTsFiles(EXAMPLES_DIR);
  if (files.length === 0) {
    throw new Error("check-examples: no TypeScript files found under examples/.");
  }
  const runnable = collectOfflineRunnableExamples();

  const workDir = mkdtempSync(join(tmpdir(), "chdf-check-examples-"));
  const tsconfigPath = join(workDir, "tsconfig.json");
  const typeRoots = [join(ROOT, "node_modules/@types")];

  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    readonly exports?: Readonly<Record<string, { readonly types?: string } | string>>;
  };
  const tsPaths: Record<string, string[]> = {};
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    const typesRel = typeof target === "string" ? undefined : target.types;
    if (!typesRel) continue;
    const spec = subpath === "." ? "@chdf/chdf" : `@chdf/chdf/${subpath.slice(2)}`;
    tsPaths[spec] = [resolve(ROOT, typesRel)];
  }

  const tsconfig = {
    compilerOptions: {
      target: "es2023",
      module: "nodenext",
      moduleResolution: "nodenext",
      lib: ["es2023", "dom"],
      types: ["node"],
      typeRoots,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      noUncheckedIndexedAccess: true,
      erasableSyntaxOnly: true,
      verbatimModuleSyntax: true,
      paths: tsPaths,
    },
    files,
  };

  try {
    writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`, "utf8");
    const tscBin = join(ROOT, "node_modules/typescript/bin/tsc");
    const res = spawnSync(process.execPath, [tscBin, "-p", tsconfigPath, "--pretty", "false"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    if (res.status !== 0) {
      const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
      throw new Error(`check-examples: TypeScript check failed:\n${output}`);
    }

    const registerPath = writeChdfLoader(workDir);
    const registerUrl = pathToFileURL(registerPath).href;
    for (const file of runnable) {
      const rel = relative(ROOT, file);
      const run = spawnSync(process.execPath, ["--import", registerUrl, file], {
        cwd: ROOT,
        encoding: "utf8",
      });
      if (run.status !== 0) {
        const output = [run.stdout, run.stderr].filter(Boolean).join("\n").trim();
        throw new Error(`check-examples: runtime execution failed for ${rel} (exit ${run.status}):\n${output}`);
      }
      if (run.stdout.includes("[object Object]") || run.stderr.includes("[object Object]")) {
        throw new Error(`check-examples: ${rel} printed "[object Object]":\n${run.stdout}\n${run.stderr}`.trim());
      }
    }

    return {
      files: files.map((f) => relative(ROOT, f)),
      executed: runnable.map((f) => relative(ROOT, f)),
      elapsedMs: Math.round(performance.now() - t0),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const result = checkExamples();
  console.log(
    `Checked ${result.files.length} example TypeScript files and executed ${result.executed.length} offline examples in ${result.elapsedMs} ms:`,
  );
  for (const file of result.files) {
    const tag = result.executed.includes(file) ? "run" : "ok ";
    console.log(`  ${tag} ${file}`);
  }
}
