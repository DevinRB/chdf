// CI link-integrity guard for GitHub Pages base-path (`/chdf/`) and Playground (`/chdf/play/`) links.
// Fails if `devinrb.github.io/play` (missing `/chdf/`) or raw HTML `href="/play` appears anywhere in source files.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SKIP_DIRS = new Set([
  ".git",
  ".scratch",
  "node_modules",
  "dist",
  "generated",
  ".vitepress/cache",
]);

const CHECK_EXT = /\.(?:md|ts|mts|js|mjs|cjs|vue|html|css|json|yml|yaml)$/i;

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly snippet: string;
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(ROOT, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || rel.endsWith("site/dist") || rel.endsWith("site/generated") || rel.endsWith("demo/dist")) {
        continue;
      }
      walk(full, out);
    } else if (entry.isFile() && CHECK_EXT.test(entry.name)) {
      if (rel === "tools/check-links.ts" || rel === "package-lock.json" || rel.endsWith("/package-lock.json")) continue;
      out.push(full);
    }
  }
}

export function checkLinks(): { readonly checked: number; readonly violations: readonly Violation[] } {
  const files: string[] = [];
  walk(ROOT, files);
  const violations: Violation[] = [];

  // 1. Verify VitePress base is `/chdf/`
  const vpConfigPath = join(ROOT, "site/.vitepress/config.mts");
  const vpConfig = readFileSync(vpConfigPath, "utf8");
  if (!/base:\s*["']\/chdf\/["']/.test(vpConfig)) {
    violations.push({
      file: "site/.vitepress/config.mts",
      line: 1,
      rule: "vitepress-base",
      snippet: 'Expected base: "/chdf/" in site/.vitepress/config.mts',
    });
  }

  // 2. Scan files for broken `/play` links outside `/chdf/play`
  const BAD_GHPAGES_RE = /devinrb\.github\.io\/play(?:\/|\b)/i;
  const BAD_RAW_HREF_RE = /href\s*=\s*["']\/play(?:\/|["'?#])/i;

  for (const full of files) {
    const rel = relative(ROOT, full).replace(/\\/g, "/");
    const lines = readFileSync(full, "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (BAD_GHPAGES_RE.test(line)) {
        violations.push({
          file: rel,
          line: i + 1,
          rule: "missing-chdf-base-url",
          snippet: line.trim().slice(0, 140),
        });
      }
      if (BAD_RAW_HREF_RE.test(line)) {
        violations.push({
          file: rel,
          line: i + 1,
          rule: "raw-root-play-href",
          snippet: line.trim().slice(0, 140),
        });
      }
    }
  }

  return { checked: files.length, violations };
}

if (import.meta.main) {
  const { checked, violations } = checkLinks();
  if (violations.length > 0) {
    console.error(`docs:check-links failed (${violations.length} violation(s) across ${checked} files):`);
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.snippet}`);
    }
    process.exit(1);
  }
  console.log(`docs:check-links passed (${checked} files checked, 0 broken /play links).`);
}
