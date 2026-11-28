// A small, fixed picture of a repository in mid-flight. The dogfood tests run
// every question on it, so a change in what the compiler emits or what a
// question returns shows up as a diff in dogfood/golden/.

import { suite } from "../tools/laws.ts";
import { lawRows, memberRows, shape, type Rows } from "./export.ts";

const at = (day: number, hour = 12): string => `2026-11-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`;

/** The instant the picture was taken. "Stale" and "the last seven days" are measured from it. */
export const NOW = at(25);

interface Extra {
  closed?: number; notPlanned?: boolean; doing?: boolean; owner?: boolean; needs?: number[];
  assignee?: string; created?: number; updated?: number;
}
const issue = (number: number, title: string, kind: string, milestone: string, extra: Extra = {}) => ({
  number,
  title,
  state: extra.closed ? "closed" : "open",
  state_reason: extra.closed ? (extra.notPlanned ? "not_planned" : "completed") : null,
  body: extra.needs ? `Needs: ${extra.needs.map((n) => `#${n}`).join(", ")}` : "",
  created_at: at(extra.created ?? 20),
  updated_at: at(extra.updated ?? extra.closed ?? extra.created ?? 20),
  closed_at: extra.closed ? at(extra.closed) : null,
  labels: [{ name: `kind:${kind}` }, ...(extra.doing ? [{ name: "doing" }] : []), ...(extra.owner ? [{ name: "owner" }] : [])],
  assignee: extra.assignee ? { login: extra.assignee } : null,
  milestone: milestone ? { title: milestone } : null,
});
const pull = (number: number, title: string, body: string, sha: string, created: string, end: { merged?: string; closed?: string; updated?: string } = {}) => ({
  number,
  title,
  body,
  state: end.merged || end.closed ? "closed" : "open",
  created_at: created,
  updated_at: end.merged ?? end.closed ?? end.updated ?? created,
  merged_at: end.merged ?? null,
  closed_at: end.merged ?? end.closed ?? null,
  head: { sha },
});

// Seven rows in the form of LAWS.md, and a test run in the form the reporter prints. L1 and the two
// rules are checked; L8 has a fixture where a property is recorded; L3 and S16 have nothing, and
// neither has the later part of L8, which no test that names L8 can check.
const LAWS = `
**Last milestone closed: none.**
| L1 | frames | no request is made | fixture | \`laws/L01-explicit-execution\` | M1A |
| L3 | plans | rewrites preserve rows | property | \`laws/L03-rewrites-preserve\` | M1A |
| L8 | values | a value travels as a parameter | property | \`laws/L08-no-splices\` | M1A |
| L8/wire | values | a value travels as a parameter | property | \`laws/L08-no-splices/wire\` | M1C on the wire |
| S2 | Every sort emits explicit NULL placement. | fixture | \`semantics/S02\` | M1A |
| S4 | Over no rows, counts are 0. | fixture | \`semantics/S04\` | M1A |
| S16 | Buckets are left-closed. | fixture | \`semantics/S16\` | M2 |
`;
const RAN = `
✔ L1 [fixture]: a frame is not thenable (0.7ms)
✔ L8 [fixture]: every value is a parameter (0.9ms)
✔ S2, S4 [fixture]: NULLs sort last, and no rows give 0 (1.2ms)
`;

const repository = shape(
  {
    issues: [
      issue(1, "B1: Repository, CI and protected paths", "package", "M0", { closed: 21 }),
      issue(2, "B3: Conformance harness", "package", "M0", { closed: 22, needs: [1] }),
      // Claimed, and its pull request moved this morning: the claim is fresh, though the issue itself is quiet.
      issue(3, "E1: Namespaces and completion", "experiment", "M0", { doing: true, needs: [1], assignee: "ada", updated: 21 }),
      issue(4, "E2: Codecs", "experiment", "M0", { needs: [1] }),
      issue(5, "E7: Plan hash", "experiment", "M0", { needs: [1] }),
      issue(6, "A1: Canonical values", "package", "M1A", { needs: [1] }),
      issue(7, "A2: Plan nodes and loadPlan", "package", "M1A", { needs: [5, 6] }),
      issue(8, "A6: Pass 1, bind and type", "package", "M1A", { needs: [7] }),
      issue(9, "No verb for the time between two instants", "friction", "", {}),
      issue(10, "Staging emits more stages than it needs", "friction", "", { closed: 24 }),
      issue(11, "Choose a licence", "decision", "M0", { owner: true }),
      { ...issue(12, "A pull request, which is not an issue", "package", "M0"), pull_request: {} },
      { ...issue(16, "Status", "package", ""), labels: [{ name: "status" }] },
      // Claimed four days ago and nothing since: a stale claim, with no pull request.
      issue(17, "E3: The type table", "experiment", "M0", { doing: true, assignee: "grace", updated: 21 }),
      // Closed as not planned: dropped, not done, and #19 no longer waits for it.
      issue(18, "E9: Arrow in the browser", "experiment", "M0", { closed: 23, notPlanned: true }),
      issue(19, "E4: Wire formats", "experiment", "M0", { needs: [18] }),
      // Closed more than seven days before NOW.
      issue(20, "B0: Bootstrap seed", "package", "M0", { created: 10, closed: 14 }),
      // Nothing in its body: what it needs is GitHub's "blocked by" relation, below.
      issue(21, "A7: Pass 2, lower", "package", "M1A"),
      // Friction that turned out to be a misreading: dropped, so it was found and not fixed.
      issue(24, "sortBy has no descending form", "friction", "", { created: 15, closed: 16, notPlanned: true }),
    ],
    // #21 is blocked by #8, which is open, and by #1, which is closed. #7 names #6 both ways, and it counts once.
    blockedBy: { 21: [{ number: 8, state: "open" }, { number: 1, state: "closed" }], 7: [{ number: 6, state: "open" }] },
    // #14 is waiting on a run, #22 failed and #23 passed. #15 was closed unmerged, so it closes nothing.
    pulls: [
      pull(12, "B1: scaffold", "Closes #1", "c12", at(21, 9), { merged: at(21, 11) }),
      pull(13, "B3: harness", "Closes #2", "c13", at(22, 8), { merged: at(22, 14) }),
      pull(14, "E1: namespaces", "Closes #3", "c14", at(24, 10), { updated: at(25, 9) }),
      pull(15, "Abandoned", "Closes #5", "c15", at(23, 10), { closed: at(23, 12) }),
      pull(22, "docs: a typo in the README", "", "c22", at(23, 10)),
      pull(23, "E2: codecs", "Fixes #4", "c23", at(25, 8)),
    ],
    runs: [
      { id: 101, name: "ci", event: "pull_request", conclusion: "success", status: "completed", created_at: at(21, 9), run_started_at: at(21, 9), updated_at: "2026-11-21T09:00:48Z" },
      { id: 102, name: "ci", event: "push", conclusion: "success", status: "completed", created_at: at(21, 11), run_started_at: at(21, 11), updated_at: "2026-11-21T11:00:52Z" },
      { id: 103, name: "ci", event: "pull_request", conclusion: "failure", status: "completed", created_at: at(22, 8), run_started_at: at(22, 8), updated_at: "2026-11-22T08:01:10Z" },
      { id: 104, name: "ci", event: "pull_request", conclusion: "success", status: "completed", created_at: at(22, 13), run_started_at: at(22, 13), updated_at: "2026-11-22T13:00:50Z" },
      { id: 105, name: "dogfood", event: "schedule", conclusion: "success", status: "completed", created_at: at(23, 6), run_started_at: at(23, 6), updated_at: "2026-11-23T06:00:30Z" },
      { id: 106, name: "dogfood", event: "schedule", conclusion: "success", status: "completed", created_at: at(24, 6), run_started_at: at(24, 6), updated_at: "2026-11-24T06:00:34Z" },
      { id: 107, name: "ci", event: "push", conclusion: null, status: "in_progress", created_at: at(24, 10), run_started_at: at(24, 10), updated_at: at(24, 10), head_sha: "c14" },
      { id: 108, name: "npm_and_yarn in /. - Update #1001", path: "dynamic/dependabot/dependabot-updates", event: "dynamic", conclusion: "success", status: "completed", created_at: at(24, 7), run_started_at: at(24, 7), updated_at: "2026-11-24T07:00:55Z" },
      { id: 109, name: "github_actions in /. - Update #1002", path: "dynamic/dependabot/dependabot-updates", event: "dynamic", conclusion: "success", status: "completed", created_at: at(24, 7), run_started_at: at(24, 7), updated_at: "2026-11-24T07:00:53Z" },
      { id: 110, name: "ci", event: "pull_request", conclusion: "failure", status: "completed", created_at: at(23, 10), run_started_at: at(23, 10), updated_at: "2026-11-23T10:01:02Z", head_sha: "c22" },
      { id: 111, name: "ci", event: "pull_request", conclusion: "success", status: "completed", created_at: at(25, 8), run_started_at: at(25, 8), updated_at: "2026-11-25T08:00:49Z", head_sha: "c23" },
    ],
  },
  Math.floor(Date.parse(NOW) / 1000),
);

// Eight members in the form of the probe's answer. Three are built. Two wait for #8 and one for #19, which are open. One
// waits for #2, which is closed: it was left behind. And one waits for #99, which the export did not read.
const MEMBERS = [
  { group: "Frame verbs", name: "Frame.filter", status: "built" },
  { group: "Frame verbs", name: "Frame.select", status: "built" },
  { group: "Expressions", name: "CoreOps.eq", status: "built" },
  { group: "Frame verbs", name: "Frame.roles", status: "specified", waits: { issue: 8, package: "A6" } },
  { group: "Frame verbs", name: "Frame.ledger", status: "specified", waits: { issue: 8, package: "A6" } },
  { group: "Results", name: "Table.rows", status: "specified", waits: { issue: 19, package: "E4" } },
  { group: "Results", name: "Table.detach", status: "specified", waits: { issue: 2, package: "B3" } },
  { group: "Local frames", name: "toLocal", status: "specified", waits: { issue: 99, package: "M5" } },
];

export const fixture: Rows = { ...repository, laws: lawRows(suite(LAWS, RAN).verdicts), members: memberRows(MEMBERS, repository.issues) };
