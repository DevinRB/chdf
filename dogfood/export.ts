// The project's exhaust, as rows: issues, pull requests and workflow runs from
// the GitHub REST API, and the laws from LAWS.md with what the law suite found.
// Read-only. In CI the workflow's own token is enough.

import type { Verdict } from "../tools/laws.ts";
import type { TableName } from "./schema.ts";

export type Rows = Record<TableName, object[]>;

interface Api {
  (path: string): Promise<unknown>;
}

const seconds = (iso: string | null | undefined): number | null => (iso ? Math.floor(Date.parse(iso) / 1000) : null);

/** `Needs: #3, #5` in an issue body names what must close first. */
export function needs(body: string | null | undefined): number[] {
  const line = /^\**Needs:?\**:?\s*(.*)$/im.exec(body ?? "")?.[1] ?? "";
  return [...line.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
}

interface RawIssue {
  number: number; title: string; state: string; body?: string | null; created_at: string; closed_at?: string | null;
  labels: ({ name?: string } | string)[]; milestone?: { title: string } | null; pull_request?: unknown;
}
interface RawPull { number: number; title: string; state: string; created_at: string; merged_at?: string | null; closed_at?: string | null }
interface RawRun { id: number; name?: string | null; path?: string | null; event: string; conclusion?: string | null; status?: string; created_at: string; run_started_at?: string | null; updated_at: string }

/**
 * The workflow a run belongs to. A workflow in the repository is known by its
 * name. A run GitHub starts itself (dependabot) has a name with the run number
 * in it, so it is known by the last segment of its path instead.
 */
export function workflowOf(run: Pick<RawRun, "name" | "path">): string {
  const path = run.path ?? "";
  if (path && !path.startsWith(".github/workflows/")) return path.split("/").at(-1) ?? "";
  return run.name ?? "";
}

/** The law suite's verdicts as rows of the `laws` table. */
export function lawRows(verdicts: readonly Verdict[]): object[] {
  return verdicts.map((v) => ({ id: v.id, kind: v.kind, evidence: v.evidence.join(", "), check: v.check, due: v.due, checked: v.checked }));
}

/** Turns API responses into table rows. Pure, so the same function serves CI and the fixture. */
export function shape(raw: { issues: RawIssue[]; pulls: RawPull[]; runs: RawRun[] }, now: number): Omit<Rows, "laws"> {
  const labelsOf = (issue: RawIssue): string[] => issue.labels.map((label) => (typeof label === "string" ? label : label.name ?? ""));
  // A pull request is not an issue, and the status issue is the report itself.
  const real = raw.issues.filter((issue) => !issue.pull_request && !labelsOf(issue).includes("status"));
  const open = new Set(real.filter((issue) => issue.state === "open").map((issue) => issue.number));
  const issues = real.map((issue) => {
    const labels = labelsOf(issue);
    const blockedBy = needs(issue.body).filter((n) => open.has(n)).length;
    const status = issue.state === "closed" ? "done" : labels.includes("doing") ? "doing" : blockedBy > 0 ? "blocked" : "ready";
    return {
      number: issue.number,
      title: issue.title,
      state: issue.state === "closed" ? "closed" : "open",
      kind: labels.find((label) => label.startsWith("kind:"))?.slice(5) ?? "",
      milestone: issue.milestone?.title ?? "",
      status,
      blocked_by: blockedBy,
      owner: labels.includes("owner"),
      created_at: seconds(issue.created_at),
      closed_at: seconds(issue.closed_at),
    };
  });
  const pulls = raw.pulls.map((pull) => {
    const end = seconds(pull.merged_at) ?? seconds(pull.closed_at) ?? now;
    return {
      number: pull.number,
      title: pull.title,
      state: pull.merged_at ? "merged" : pull.state === "closed" ? "closed" : "open",
      created_at: seconds(pull.created_at),
      merged_at: seconds(pull.merged_at),
      hours_open: Math.round(((end - (seconds(pull.created_at) ?? end)) / 3600) * 100) / 100,
    };
  });
  const runs = raw.runs
    .filter((run) => run.status === undefined || run.status === "completed")
    .map((run) => ({
      id: run.id,
      workflow: workflowOf(run),
      event: run.event,
      conclusion: run.conclusion ?? "",
      created_at: seconds(run.created_at),
      duration_s: Math.max(0, (seconds(run.updated_at) ?? 0) - (seconds(run.run_started_at ?? run.created_at) ?? 0)),
    }));
  return { issues, pulls, runs };
}

/** Reads the repository through the REST API. `pages` bounds the cost: 100 items a page. */
export async function fetchRows(repository: string, token: string, pages = 5): Promise<Omit<Rows, "laws">> {
  const api: Api = async (path) => {
    const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    });
    if (!response.ok) throw new Error(`GitHub ${response.status} on ${path}`);
    return response.json();
  };
  const paged = async <T>(path: string, pick: (page: unknown) => T[]): Promise<T[]> => {
    const all: T[] = [];
    for (let page = 1; page <= pages; page++) {
      const items = pick(await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`));
      all.push(...items);
      if (items.length < 100) break;
    }
    return all;
  };
  const [issues, pulls, runs] = await Promise.all([
    paged<RawIssue>("issues?state=all", (page) => page as RawIssue[]),
    paged<RawPull>("pulls?state=all", (page) => page as RawPull[]),
    paged<RawRun>("actions/runs", (page) => (page as { workflow_runs: RawRun[] }).workflow_runs),
  ]);
  return shape({ issues, pulls, runs }, Math.floor(Date.now() / 1000));
}
