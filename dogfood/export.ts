// The project's exhaust, as rows: issues, pull requests and workflow runs from
// the GitHub REST API, the laws from LAWS.md with what the law suite found, and
// the members of the contracts with what the probe found.
// Who holds a claim, why an issue closed, the pull request that closes it, what
// CI says about a pull request and what blocks an issue are read here too.
// Read-only: every request is a GET. In CI the workflow's own token is enough.

import type { Verdict } from "../tools/laws.ts";
import type { TableName } from "./tables.ts";

export type Rows = Record<TableName, object[]>;

export interface Api {
  (path: string): Promise<unknown>;
}

export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, path: string) {
    super(`GitHub ${status} on ${path}`);
    this.status = status;
  }
}

const seconds = (iso: string | null | undefined): number | null => (iso ? Math.floor(Date.parse(iso) / 1000) : null);

/** `Needs: #3, #5` in an issue body names what must close first. */
export function needs(body: string | null | undefined): number[] {
  const line = /^\**Needs:?\**:?\s*(.*)$/im.exec(body ?? "")?.[1] ?? "";
  return [...line.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
}

/** `Closes #3` in a pull request body, in any of the words GitHub closes an issue on. This repository's issues only. */
export function closes(body: string | null | undefined): number[] {
  return [...(body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/gi)].map((m) => Number(m[1]));
}

interface RawIssue {
  number: number; title: string; state: string; body?: string | null; created_at: string; closed_at?: string | null;
  labels: ({ name?: string } | string)[]; milestone?: { title: string } | null; pull_request?: unknown;
  updated_at?: string | null; state_reason?: string | null; assignee?: { login: string } | null; assignees?: { login: string }[] | null;
  repository_url?: string; issue_dependencies_summary?: { blocked_by?: number; total_blocked_by?: number } | null;
}
interface RawPull {
  number: number; title: string; state: string; body?: string | null; created_at: string; updated_at?: string | null;
  merged_at?: string | null; closed_at?: string | null; head?: { sha?: string } | null;
}
interface RawRun {
  id: number; name?: string | null; path?: string | null; event: string; conclusion?: string | null; status?: string;
  created_at: string; run_started_at?: string | null; updated_at: string; head_sha?: string | null;
}
/** One item of `issues/{n}/dependencies/blocked_by`: an issue, which may live in another repository. */
export interface RawBlocker { number: number; state: string; repository_url?: string }
/** GitHub's "blocked by" relation, by the number of the issue that is blocked. */
export type Blockers = Readonly<Record<number, readonly RawBlocker[]>>;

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

/**
 * The probe's members (`dogfood/coverage.ts`) as rows of the `members` table. Each one that is not built names the
 * issue of the package that builds it, and `issues`, the rows of the `issues` table, say whether that issue is open.
 */
export function memberRows(members: readonly { readonly group: string; readonly name: string; readonly status: string; readonly waits?: { readonly issue: number; readonly package: string } }[], issues: readonly object[]): object[] {
  const state = new Map((issues as { number: number; state: string }[]).map((issue) => [issue.number, issue.state]));
  return members.map((m) => ({ name: m.name, area: m.group, built: m.status === "built", package: m.waits?.package ?? "", issue: m.waits?.issue ?? null, issue_state: m.waits ? state.get(m.waits.issue) ?? "unknown" : null }));
}

/** The law suite's verdicts as rows of the `laws` table. */
export function lawRows(verdicts: readonly Verdict[]): object[] {
  return verdicts.map((v) => ({ id: v.id, law: v.law, part: v.part, kind: v.kind, evidence: v.evidence.join(", "), check: v.check, due: v.due, checked: v.checked }));
}

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

/**
 * What CI says about a commit, from the last run of each workflow on it: any
 * failed is failing, else any unfinished is pending, else any passed is
 * passing. A cancelled or skipped run says nothing.
 */
export function ciOf(sha: string | null | undefined, runs: readonly RawRun[]): "passing" | "failing" | "pending" | "none" {
  if (!sha) return "none";
  const last = new Map<string, RawRun>();
  for (const run of runs) {
    if (run.head_sha !== sha) continue;
    const workflow = workflowOf(run);
    const seen = last.get(workflow);
    if (!seen || run.created_at > seen.created_at || (run.created_at === seen.created_at && run.id > seen.id)) last.set(workflow, run);
  }
  const latest = [...last.values()];
  if (latest.some((run) => FAILED.has(run.conclusion ?? ""))) return "failing";
  if (latest.some((run) => run.status !== undefined && run.status !== "completed")) return "pending";
  return latest.some((run) => run.conclusion === "success") ? "passing" : "none";
}

/** An issue closed as not planned, or as a duplicate, was dropped: it is not done. */
const DROPPED = new Set(["not_planned", "duplicate"]);

/** Turns API responses into table rows. Pure, so the same function serves CI and the fixture. */
export function shape(raw: { issues: RawIssue[]; pulls: RawPull[]; runs: RawRun[]; blockedBy?: Blockers }, now: number): Omit<Rows, "laws" | "members"> {
  const labelsOf = (issue: RawIssue): string[] => issue.labels.map((label) => (typeof label === "string" ? label : label.name ?? ""));
  // A pull request is not an issue, and the status issue is the report itself.
  const real = raw.issues.filter((issue) => !issue.pull_request && !labelsOf(issue).includes("status"));
  const open = new Set(real.filter((issue) => issue.state === "open").map((issue) => issue.number));
  // The pull requests that say they close each issue. One closed without merging closes nothing.
  const closing = new Map<number, RawPull[]>();
  for (const pull of raw.pulls) {
    if (pull.state === "closed" && !pull.merged_at) continue;
    for (const n of new Set(closes(pull.body))) closing.set(n, [...(closing.get(n) ?? []), pull]);
  }
  const issues = real.map((issue) => {
    const labels = labelsOf(issue);
    // A need is an open issue named on the `Needs:` line or by GitHub's "blocked by" relation. An issue
    // here counts once however it is named. One in another repository is known by the state the relation gives.
    const blocking = new Set<string>(needs(issue.body).filter((n) => open.has(n)).map(String));
    for (const blocker of raw.blockedBy?.[issue.number] ?? []) {
      if (blocker.state !== "open") continue;
      const here = !blocker.repository_url || !issue.repository_url || blocker.repository_url === issue.repository_url;
      blocking.add(here ? String(blocker.number) : `${blocker.repository_url}#${blocker.number}`);
    }
    const blockedBy = blocking.size;
    const closed = DROPPED.has(issue.state_reason ?? "") ? "dropped" : "done";
    const status = issue.state === "closed" ? closed : labels.includes("doing") ? "doing" : blockedBy > 0 ? "blocked" : "ready";
    const candidates = closing.get(issue.number) ?? [];
    const openPull = candidates.filter((pull) => pull.state === "open").sort((a, b) => b.number - a.number)[0];
    const merged = candidates.filter((pull) => pull.merged_at).sort((a, b) => (seconds(b.merged_at) ?? 0) - (seconds(a.merged_at) ?? 0))[0];
    const created = seconds(issue.created_at);
    return {
      number: issue.number,
      title: issue.title,
      state: issue.state === "closed" ? "closed" : "open",
      kind: labels.find((label) => label.startsWith("kind:"))?.slice(5) ?? "",
      milestone: issue.milestone?.title ?? "",
      status,
      blocked_by: blockedBy,
      assignee: issue.assignee?.login ?? issue.assignees?.[0]?.login ?? "",
      pull: (openPull ?? merged)?.number ?? null,
      owner: labels.includes("owner"),
      labels: labels.filter(Boolean),
      created_at: created,
      active_at: Math.max(seconds(issue.updated_at) ?? created ?? 0, seconds(openPull?.updated_at) ?? 0),
      closed_at: seconds(issue.closed_at),
    };
  });
  const pulls = raw.pulls.map((pull) => ({
    number: pull.number,
    title: pull.title,
    state: pull.merged_at ? "merged" : pull.state === "closed" ? "closed" : "open",
    created_at: seconds(pull.created_at),
    merged_at: seconds(pull.merged_at),
    closed_at: seconds(pull.closed_at),
    closes: closes(pull.body)[0] ?? null,
    ci: ciOf(pull.head?.sha, raw.runs),
  }));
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
  const dailyMap = new Map<string, { day: number; workflow: string; runs: number; total_duration_s: number; slowest_s: number }>();
  for (const r of runs) {
    const day = Math.floor((r.created_at ?? 0) / 86_400) * 86_400;
    const key = `${r.workflow}\0${day}`;
    const cur = dailyMap.get(key);
    if (cur) {
      cur.runs += 1;
      cur.total_duration_s += r.duration_s;
      if (r.duration_s > cur.slowest_s) cur.slowest_s = r.duration_s;
    } else {
      dailyMap.set(key, { day, workflow: r.workflow, runs: 1, total_duration_s: r.duration_s, slowest_s: r.duration_s });
    }
  }
  const run_daily = [...dailyMap.values()].sort((a, b) => (a.workflow < b.workflow ? -1 : a.workflow > b.workflow ? 1 : a.day - b.day));
  return { issues, pulls, runs, run_daily };
}

/**
 * The open issues whose "blocked by" relation is worth a request. An issue says
 * how many it has (`issue_dependencies_summary`), so most cost nothing. One that
 * does not say is asked. `most` bounds the requests.
 */
export function withBlockers(issues: readonly RawIssue[], most: number): number[] {
  return issues
    .filter((issue) => issue.state === "open" && !issue.pull_request)
    .filter((issue) => !issue.issue_dependencies_summary || (issue.issue_dependencies_summary.total_blocked_by ?? issue.issue_dependencies_summary.blocked_by ?? 0) > 0)
    .map((issue) => issue.number)
    .slice(0, most);
}

/** Where the API has no such relation (404, 410), nothing is blocked by it. Any other failure is a failure. */
export async function blockersOf(number: number, api: Api): Promise<RawBlocker[]> {
  try {
    const found = await api(`issues/${number}/dependencies/blocked_by?per_page=100`);
    return Array.isArray(found) ? (found as RawBlocker[]) : [];
  } catch (error) {
    if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) return [];
    throw error;
  }
}

/** The most "blocked by" requests one export makes. */
const BLOCKED_BY_REQUESTS = 60;

/**
 * Reads the repository through the REST API. `pages` bounds the cost: 100 items
 * a page over three lists, and at most 60 requests for the "blocked by"
 * relation. The closing pull request and what CI says come from those lists.
 */
export async function fetchRows(repository: string, token: string, now: number, pages = 5): Promise<Omit<Rows, "laws" | "members">> {
  const api: Api = async (path) => {
    const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    });
    if (!response.ok) throw new GitHubError(response.status, path);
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
  const blockedBy: Record<number, RawBlocker[]> = {};
  const asked = withBlockers(issues, BLOCKED_BY_REQUESTS);
  for (let i = 0; i < asked.length; i += 10) {
    await Promise.all(asked.slice(i, i + 10).map(async (number) => void (blockedBy[number] = await blockersOf(number, api))));
  }
  return shape({ issues, pulls, runs, blockedBy }, now);
}
