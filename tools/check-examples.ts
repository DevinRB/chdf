import { readdirSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

export function checkExamples(): { readonly files: readonly string[]; readonly elapsedMs: number } {
  const t0 = performance.now();
  const files = collectTsFiles(EXAMPLES_DIR);
  if (files.length === 0) {
    throw new Error("check-examples: no TypeScript files found under examples/.");
  }

  const workDir = mkdtempSync(join(tmpdir(), "chdf-check-examples-"));
  const tsconfigPath = join(workDir, "tsconfig.json");
  const typeRoots = [join(ROOT, "node_modules/@types")];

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
      paths: {
        "@chdf/chdf": [join(ROOT, "dist/index.d.ts")],
        "@chdf/chdf/*": [join(ROOT, "dist/*.d.ts")],
      },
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
    return {
      files: files.map((f) => relative(ROOT, f)),
      elapsedMs: Math.round(performance.now() - t0),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const result = checkExamples();
  console.log(`Checked ${result.files.length} example TypeScript files in ${result.elapsedMs} ms:`);
  for (const file of result.files) {
    console.log(`  ok  ${file}`);
  }
}
