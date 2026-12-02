// Spec lock gate: modifying protected spec or law files requires adding a
// decision record in the same PR (AGENTS.md). Kept separate from gates.ts so
// unit tests can run it against temporary git repositories.

import { spawn } from "node:child_process";

/** Files that cannot be modified without a decision record (AGENTS.md). */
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
 * Lists all paths changed since the merge base with `base` (committed, staged,
 * unstaged, and untracked). Returns undefined if `base` cannot be resolved.
 */
export async function changedSince(base: string, cwd = "."): Promise<string[] | undefined> {
  const merge = await git(cwd, "merge-base", base, "HEAD");
  if (merge.code !== 0) return undefined;
  const tracked = await git(cwd, "diff", "--name-only", merge.output.trim());
  const untracked = await git(cwd, "ls-files", "--others", "--exclude-standard", "--full-name");
  return [...new Set([...lines(tracked.output), ...lines(untracked.output)])];
}

/** Evaluates whether protected file changes include a decision record. */
export function verdict(changed: readonly string[]): LockResult {
  const touched = changed.filter((path) => PROTECTED.includes(path));
  const decided = changed.some((path) => /^decisions\/\d{4}-.+\.md$/.test(path));
  if (touched.length && !decided) {
    return { ok: false, note: "", output: `${touched.join(", ")} modified without a decision record. Add decisions/NNNN-title.md in the same PR (AGENTS.md).` };
  }
  return { ok: true, note: touched.length ? `${touched.length} protected file(s) with decision record` : "", output: "" };
}

export async function specLock(base: string, cwd = "."): Promise<LockResult> {
  const changed = await changedSince(base, cwd);
  return changed ? verdict(changed) : { ok: true, note: `no ${base} ref to compare against`, output: "" };
}
