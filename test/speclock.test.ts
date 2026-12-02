// Unit tests for the spec lock gate using temporary git repositories.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { specLock } from "../tools/speclock.ts";

/** Creates a temporary git repository with one commit on `main`, cleaned up after the test. */
function repository(t: TestContext): { dir: string; write(path: string, text?: string): void; git(...args: string[]): void } {
  const dir = mkdtempSync(join(tmpdir(), "chdf-speclock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe" });
  };
  const write = (path: string, text = "x\n"): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  git("init", "--quiet", "--initial-branch=main");
  write("README.md");
  git("add", ".");
  git("commit", "--quiet", "--no-verify", "-m", "base");
  return { dir, write, git };
}

test("spec lock: fails on untracked protected file without a decision record", async (t) => {
  const repo = repository(t);
  repo.write("LAWS.md");
  const result = await specLock("main", repo.dir);
  assert.equal(result.ok, false);
  assert.match(result.output, /^LAWS\.md modified without a decision record/);
});

test("spec lock: passes when an untracked decision record accompanies an untracked protected file", async (t) => {
  const repo = repository(t);
  repo.write("spec/spec.md");
  repo.write("decisions/0002-why.md");
  const result = await specLock("main", repo.dir);
  assert.deepEqual(result, { ok: true, note: "1 protected file(s) with decision record", output: "" });
});

test("spec lock: fails on committed protected file change until a decision record is added", async (t) => {
  const repo = repository(t);
  repo.write("spec/contracts.ts");
  repo.git("add", ".");
  repo.git("commit", "--quiet", "--no-verify", "-m", "contracts");
  assert.equal((await specLock("main~1", repo.dir)).ok, false);
  repo.write("decisions/0003-contracts.md");
  assert.equal((await specLock("main~1", repo.dir)).ok, true);
});

test("spec lock: ignores gitignored/unrelated files and passes when base ref is absent", async (t) => {
  const repo = repository(t);
  repo.write(".gitignore", "LAWS.md\n");
  repo.write("LAWS.md");
  repo.write("notes.md");
  assert.deepEqual(await specLock("main", repo.dir), { ok: true, note: "", output: "" });
  assert.deepEqual(await specLock("origin/main", repo.dir), { ok: true, note: "no origin/main ref to compare against", output: "" });
});
