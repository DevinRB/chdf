// Audits `@ts-expect-error` directives in spec/contracts.test-d.ts.
// TypeScript checks that each directive catches *some* error, but not *which*
// error. This script strips every directive, runs tsc, and verifies that each
// line fails with the exact TS error code pinned in spec/rejections.txt.
//
//   node tools/audit-expect.ts <path-to-tsc>            verify pinned rejections
//   node tools/audit-expect.ts <path-to-tsc> --update   re-pin (npm run golden)
//   node tools/audit-expect.ts <path-to-tsc> --show     print full error messages

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (!process.argv[2]) throw new Error("Usage: node tools/audit-expect.ts <path-to-tsc> [--update | --show]");
const tsc = resolve(process.argv[2]);
const root = new URL("../spec/", import.meta.url).pathname;
const pinFile = join(root, "rejections.txt");
const work = mkdtempSync(join(tmpdir(), "chdf-expect-"));

try {
  for (const name of ["contracts.ts", "tsconfig.json"]) copyFileSync(join(root, name), join(work, name));
  const expects: { line: number; reason: string }[] = [];
  const stripped = readFileSync(join(root, "contracts.test-d.ts"), "utf8")
    .split("\n")
    .map((text, i) => {
      const m = /^(\s*)\/\/\s*@ts-expect-error\s*(.*)$/.exec(text);
      if (!m) return text;
      expects.push({ line: i + 1, reason: m[2]!.trim() });
      return `${m[1]}// (expect) ${m[2]}`;
    });
  writeFileSync(join(work, "contracts.test-d.ts"), stripped.join("\n"));

  const run = spawnSync(process.execPath, [tsc, "-p", work, "--pretty", "false"], { encoding: "utf8", cwd: work });
  const errors = new Map<number, { code: string; message: string }>();
  for (const text of run.stdout.split("\n")) {
    const m = /\.test-d\.ts\((\d+),\d+\): error (TS\d+): (.*)$/.exec(text);
    if (m && !errors.has(Number(m[1]))) errors.set(Number(m[1]), { code: m[2]!, message: m[3]! });
  }

  const covered = new Set(expects.map((e) => e.line + 1));
  const silent = expects.filter((e) => !errors.has(e.line + 1));
  const stray = [...errors].filter(([line]) => !covered.has(line));
  for (const e of silent) console.error(`contracts.test-d.ts:${e.line}: expected error on next line, but compiled cleanly (${e.reason})`);
  for (const [line, error] of stray) console.error(`contracts.test-d.ts:${line}: unexpected compiler error: ${error.code} ${error.message.slice(0, 140)}`);
  if (process.argv.includes("--show")) {
    for (const e of expects) console.log(`L${e.line} [${e.reason}]\n    ${errors.get(e.line + 1)?.code ?? "NO ERROR"} ${errors.get(e.line + 1)?.message ?? ""}`);
  }

  // One line per rejection in file order, keyed by reason so line-number shifts do not churn the file.
  const actual = `${expects.map((e) => `${errors.get(e.line + 1)?.code ?? "none"}  ${e.reason}`).join("\n")}\n`;
  let moved = 0;
  if (process.argv.includes("--update") || !existsSync(pinFile)) writeFileSync(pinFile, actual);
  else {
    const pinned = readFileSync(pinFile, "utf8");
    if (pinned !== actual) {
      const before = pinned.split("\n");
      const after = actual.split("\n");
      for (let i = 0; i < Math.max(before.length, after.length); i++) {
        if (before[i] !== after[i]) {
          moved++;
          if (moved <= 10) console.error(`spec/rejections.txt:${i + 1}: expected "${before[i] ?? ""}", got "${after[i] ?? ""}"`);
        }
      }
      console.error("Pinned rejections do not match compiler output. If this change is intentional, run `npm run golden`.");
    }
  }

  if (silent.length || stray.length || moved) process.exitCode = 1;
  else console.log(`${expects.length} rejections, each failing on the expected line with its pinned error`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
