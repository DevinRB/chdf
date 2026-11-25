// Turns tools/seed/backlog.ts into labels, milestones and issues. It runs as
// the first step of the status workflow and does its work once: when the last
// issue exists it creates the label `seed:done`, and every later run stops at
// that label. An interrupted run resumes, because issues are matched by title.
//
//   node tools/seed/seed.ts            needs GITHUB_REPOSITORY and GITHUB_TOKEN
//   node tools/seed/seed.ts --dry-run  prints what it would create

import { labels, milestones, seeds, type Seed } from "./backlog.ts";

const DONE = "seed:done";
const dry = process.argv.includes("--dry-run");
const repository = process.env["GITHUB_REPOSITORY"];
const token = process.env["GITHUB_TOKEN"];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`GitHub ${response.status} on ${method} ${path}: ${(await response.text()).slice(0, 300)}`);
  // GitHub asks for a pause between writes that create content.
  if (method !== "GET") await sleep(1100);
  return (await response.json()) as T;
}

async function all<T>(path: string): Promise<T[]> {
  const found: T[] = [];
  for (let page = 1; ; page++) {
    const items = await api<T[]>(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    found.push(...items);
    if (items.length < 100) return found;
  }
}

/** Seeds in an order where everything an issue needs already has a number. */
export function ordered(list: readonly Seed[]): Seed[] {
  const byKey = new Map(list.map((seed) => [seed.key, seed]));
  const out: Seed[] = [];
  const state = new Map<string, "open" | "done">();
  const visit = (seed: Seed, path: readonly string[]): void => {
    if (state.get(seed.key) === "done") return;
    if (state.get(seed.key) === "open") throw new Error(`The backlog has a cycle: ${[...path, seed.key].join(" -> ")}`);
    state.set(seed.key, "open");
    for (const need of seed.needs ?? []) {
      const other = byKey.get(need);
      if (!other) throw new Error(`${seed.key} needs ${need}, which is not in the backlog.`);
      visit(other, [...path, seed.key]);
    }
    state.set(seed.key, "done");
    out.push(seed);
  };
  for (const seed of list) visit(seed, []);
  return out;
}

/** The issue body, in the shape of .github/ISSUE_TEMPLATE/package.md. */
export function body(seed: Seed, numbers: ReadonlyMap<string, number>): string {
  const parts = [seed.goal];
  if (seed.done?.length) parts.push(`**Done when**\n\n${seed.done.map((line) => `- [ ] ${line}`).join("\n")}`);
  if (seed.today) parts.push(`**Today.** ${seed.today}`);
  if (seed.dogfood) parts.push(`**Dogfood.** ${seed.dogfood}`);
  if (seed.spec) parts.push(`Spec: ${seed.spec}`);
  const needs = (seed.needs ?? []).map((key) => `#${numbers.get(key) ?? `?${key}`}`);
  if (needs.length) parts.push(`Needs: ${needs.join(", ")}`);
  return `${parts.join("\n\n")}\n`;
}

async function main(): Promise<void> {
  const plan = ordered(seeds);
  if (dry) {
    const numbers = new Map(plan.map((seed, i) => [seed.key, i + 1]));
    for (const seed of plan) console.log(`#${numbers.get(seed.key)} [${seed.kind}${seed.milestone ? `, ${seed.milestone}` : ""}${seed.owner ? ", owner" : ""}${seed.closed ? ", closed" : ""}] ${seed.title}`);
    console.log(`\n${body(plan.find((seed) => seed.key === "A9")!, numbers)}`);
    console.log(`${labels.length} labels, ${milestones.length} milestones, ${plan.length} issues`);
    return;
  }

  if (!repository || !token) throw new Error("seed needs GITHUB_REPOSITORY (owner/name) and GITHUB_TOKEN.");
  const haveLabels = new Set((await all<{ name: string }>("labels")).map((label) => label.name));
  if (haveLabels.has(DONE)) {
    console.log("seed: already done");
    return;
  }
  for (const label of labels) if (!haveLabels.has(label.name)) await api("labels", "POST", label);

  const haveMilestones = new Map((await all<{ title: string; number: number }>("milestones?state=all")).map((m) => [m.title, m.number]));
  for (const milestone of milestones) {
    if (!haveMilestones.has(milestone.title)) haveMilestones.set(milestone.title, (await api<{ number: number }>("milestones", "POST", milestone)).number);
  }

  const existing = new Map((await all<{ title: string; number: number; pull_request?: unknown }>("issues?state=all")).filter((issue) => !issue.pull_request).map((issue) => [issue.title, issue.number]));
  const numbers = new Map<string, number>();
  let created = 0;
  for (const seed of plan) {
    const found = existing.get(seed.title);
    if (found !== undefined) {
      numbers.set(seed.key, found);
      continue;
    }
    const issue = await api<{ number: number }>("issues", "POST", {
      title: seed.title,
      body: body(seed, numbers),
      labels: [`kind:${seed.kind}`, ...(seed.owner ? ["owner"] : [])],
      ...(seed.milestone ? { milestone: haveMilestones.get(seed.milestone) } : {}),
    });
    numbers.set(seed.key, issue.number);
    created++;
    if (seed.closed) await api(`issues/${issue.number}`, "PATCH", { state: "closed", state_reason: "completed" });
  }

  await api("labels", "POST", { name: DONE, color: "e8e9e9", description: "The bootstrap backlog was seeded. tools/seed/ can be removed." });
  console.log(`seed: ${created} issues created, ${plan.length - created} already there`);
}

if (import.meta.main) await main();
