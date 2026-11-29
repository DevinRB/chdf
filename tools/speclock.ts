// The spec lock: the spec and the laws change only together with a decision
// record (AGENTS.md). Kept apart from gates.ts so a test can run it against a
// throwaway repository.

import { spawn } from "node:child_process";

/** What only a decision record may change (AGENTS.md). */
export const PROTECTED: readonly string[] = ["spec/spec.md", "spec/contracts.ts", "spec/expr.ebnf", "spec/source.ebnf", "LAWS.md"];

export interface LockResult {
  readonly ok: boolean;
  readonly note: string;
  readonly output: string;
}

const git = (cwd: string, ...args: string[]): Promise<{ code: number; output: string }> =>
  new Promise((resolve) => {
    const child = spawn("git", args, { cwd });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.on("error", () => resolve({ code: 1, output: "" }));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });

const lines = (output: string): string[] => output.split("\n").filter(Boolean);

/**
 * Every path that differs from the merge base with `base`: committed, staged,
 * unstaged, and new files not yet added (which `git diff` alone leaves out).
 * Undefined when there is no such base to compare with.
 */
export async function changedSince(base: string, cwd = "."): Promise<string[] | undefined> {
  const merge = await git(cwd, "merge-base", base, "HEAD");
  if (merge.code !== 0) return undefined;
  const tracked = await git(cwd, "diff", "--name-only", merge.output.trim());
  const untracked = await git(cwd, "ls-files", "--others", "--exclude-standard", "--full-name");
  return [...new Set([...lines(tracked.output), ...lines(untracked.output)])];
}

/** The verdict for a list of changed paths. */
export function verdict(changed: readonly string[]): LockResult {
  const touched = changed.filter((path) => PROTECTED.includes(path));
  const decided = changed.some((path) => /^decisions\/\d{4}-.+\.md$/.test(path));
  if (touched.length && !decided) {
    return { ok: false, note: "", output: `${touched.join(", ")} changed with no decision record. Add decisions/NNNN-title.md in the same pull request (AGENTS.md).` };
  }
  return { ok: true, note: touched.length ? `${touched.length} protected file(s), with a decision` : "", output: "" };
}

export async function specLock(base: string, cwd = "."): Promise<LockResult> {
  const changed = await changedSince(base, cwd);
  return changed ? verdict(changed) : { ok: true, note: `no ${base} to compare with`, output: "" };
}
