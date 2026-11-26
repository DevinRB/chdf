// The spec lock gate, run against a throwaway repository: never this one.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { specLock } from "../tools/speclock.ts";

/** A repository with one commit on `main`, removed when the test ends. */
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

test("spec lock: an untracked new protected file with no decision record fails", async (t) => {
  const repo = repository(t);
  repo.write("LAWS.md");
  const result = await specLock("main", repo.dir);
  assert.equal(result.ok, false);
  assert.match(result.output, /^LAWS\.md changed with no decision record/);
});

test("spec lock: an untracked decision record beside an untracked protected file passes", async (t) => {
  const repo = repository(t);
  repo.write("spec/spec.md");
  repo.write("decisions/0002-why.md");
  const result = await specLock("main", repo.dir);
  assert.deepEqual(result, { ok: true, note: "1 protected file(s), with a decision", output: "" });
});

test("spec lock: a committed change to a protected file fails, and an untracked decision record satisfies it", async (t) => {
  const repo = repository(t);
  repo.write("spec/contracts.ts");
  repo.git("add", ".");
  repo.git("commit", "--quiet", "--no-verify", "-m", "contracts");
  assert.equal((await specLock("main~1", repo.dir)).ok, false);
  repo.write("decisions/0003-contracts.md");
  assert.equal((await specLock("main~1", repo.dir)).ok, true);
});

test("spec lock: an ignored file and an unrelated untracked file do not trip it, and no base is not a failure", async (t) => {
  const repo = repository(t);
  repo.write(".gitignore", "LAWS.md\n");
  repo.write("LAWS.md");
  repo.write("notes.md");
  assert.deepEqual(await specLock("main", repo.dir), { ok: true, note: "", output: "" });
  assert.deepEqual(await specLock("origin/main", repo.dir), { ok: true, note: "no origin/main to compare with", output: "" });
});
