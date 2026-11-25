// Every `@ts-expect-error` in the type tests is a case the contracts must
// reject. The compiler already fails on a directive nothing triggers. What it
// cannot tell is why a line fails: a directive is satisfied by any error, so a
// rejection can keep passing for the wrong reason after the contracts change.
//
// This removes each directive, compiles, and compares the error code under it
// with the one pinned in spec/rejections.txt.
//
//   node tools/audit-expect.ts <path to tsc>            check
//   node tools/audit-expect.ts <path to tsc> --update   re-pin (npm run golden)
//   node tools/audit-expect.ts <path to tsc> --show     print each rejection's message

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (!process.argv[2]) throw new Error("usage: node tools/audit-expect.ts <path to tsc> [--update | --show]");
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
  for (const e of silent) console.error(`contracts.test-d.ts:${e.line}: nothing fails on the next line: ${e.reason}`);
  for (const [line, error] of stray) console.error(`contracts.test-d.ts:${line}: an error no directive expects: ${error.code} ${error.message.slice(0, 140)}`);
  if (process.argv.includes("--show")) {
    for (const e of expects) console.log(`L${e.line} [${e.reason}]\n    ${errors.get(e.line + 1)?.code ?? "NO ERROR"} ${errors.get(e.line + 1)?.message ?? ""}`);
  }

  // One line per rejection, in file order, keyed by its reason so that adding a test moves nothing.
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
          if (moved <= 10) console.error(`spec/rejections.txt:${i + 1}: pinned "${before[i] ?? ""}", now "${after[i] ?? ""}"`);
        }
      }
      console.error("A rejection now fails for a different reason, or the tests changed. If that is intended: npm run golden");
    }
  }

  if (silent.length || stray.length || moved) process.exitCode = 1;
  else console.log(`${expects.length} rejections, each failing on its own line for the pinned reason`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
