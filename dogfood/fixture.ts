// A small, fixed picture of a repository in mid-flight. The dogfood tests run
// every question on it, so a change in what the compiler emits or what a
// question returns shows up as a diff in dogfood/golden/.

import { suite } from "../tools/laws.ts";
import { lawRows, shape, type Rows } from "./export.ts";

const at = (day: number, hour = 12): string => `2026-11-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`;
const issue = (number: number, title: string, kind: string, milestone: string, extra: { closed?: number; doing?: boolean; owner?: boolean; needs?: number[] } = {}) => ({
  number,
  title,
  state: extra.closed ? "closed" : "open",
  body: extra.needs ? `Needs: ${extra.needs.map((n) => `#${n}`).join(", ")}` : "",
  created_at: at(20),
  closed_at: extra.closed ? at(extra.closed) : null,
  labels: [{ name: `kind:${kind}` }, ...(extra.doing ? [{ name: "doing" }] : []), ...(extra.owner ? [{ name: "owner" }] : [])],
  milestone: milestone ? { title: milestone } : null,
});

// Six rows in the form of LAWS.md, and a test run in the form the reporter prints. L1 and the two
// rules are checked; L8 has a fixture where a property is recorded; L3 and S16 have nothing.
const LAWS = `
| L1 | frames | no request is made | fixture | \`laws/L01-explicit-execution\` | M1A |
| L3 | plans | rewrites preserve rows | property | \`laws/L03-rewrites-preserve\` | M1A |
| L8 | values | a value travels as a parameter | property | \`laws/L08-no-splices\` | M1A, and M1C on the wire |
| S2 | Every sort emits explicit NULL placement. | \`semantics/S02\` | M1A |
| S4 | Over no rows, counts are 0. | \`semantics/S04\` | M1A |
| S16 | Buckets are left-closed. | \`semantics/S16\` | M2 |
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
      issue(3, "E1: Namespaces and completion", "experiment", "M0", { doing: true, needs: [1] }),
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
    ],
    pulls: [
      { number: 12, title: "B1: scaffold", state: "closed", created_at: at(21, 9), merged_at: at(21, 11), closed_at: at(21, 11) },
      { number: 13, title: "B3: harness", state: "closed", created_at: at(22, 8), merged_at: at(22, 14), closed_at: at(22, 14) },
      { number: 14, title: "E1: namespaces", state: "open", created_at: at(24, 10), merged_at: null, closed_at: null },
      { number: 15, title: "Abandoned", state: "closed", created_at: at(23, 10), merged_at: null, closed_at: at(23, 12) },
    ],
    runs: [
      { id: 101, name: "ci", event: "pull_request", conclusion: "success", status: "completed", created_at: at(21, 9), run_started_at: at(21, 9), updated_at: "2026-11-21T09:00:48Z" },
      { id: 102, name: "ci", event: "push", conclusion: "success", status: "completed", created_at: at(21, 11), run_started_at: at(21, 11), updated_at: "2026-11-21T11:00:52Z" },
      { id: 103, name: "ci", event: "pull_request", conclusion: "failure", status: "completed", created_at: at(22, 8), run_started_at: at(22, 8), updated_at: "2026-11-22T08:01:10Z" },
      { id: 104, name: "ci", event: "pull_request", conclusion: "success", status: "completed", created_at: at(22, 13), run_started_at: at(22, 13), updated_at: "2026-11-22T13:00:50Z" },
      { id: 105, name: "dogfood", event: "schedule", conclusion: "success", status: "completed", created_at: at(23, 6), run_started_at: at(23, 6), updated_at: "2026-11-23T06:00:30Z" },
      { id: 106, name: "dogfood", event: "schedule", conclusion: "success", status: "completed", created_at: at(24, 6), run_started_at: at(24, 6), updated_at: "2026-11-24T06:00:34Z" },
      { id: 107, name: "ci", event: "push", conclusion: null, status: "in_progress", created_at: at(24, 10), run_started_at: at(24, 10), updated_at: at(24, 10) },
      { id: 108, name: "npm_and_yarn in /. - Update #1001", path: "dynamic/dependabot/dependabot-updates", event: "dynamic", conclusion: "success", status: "completed", created_at: at(24, 7), run_started_at: at(24, 7), updated_at: "2026-11-24T07:00:55Z" },
      { id: 109, name: "github_actions in /. - Update #1002", path: "dynamic/dependabot/dependabot-updates", event: "dynamic", conclusion: "success", status: "completed", created_at: at(24, 7), run_started_at: at(24, 7), updated_at: "2026-11-24T07:00:53Z" },
    ],
  },
  Math.floor(Date.parse(at(25)) / 1000),
);

export const fixture: Rows = { ...repository, laws: lawRows(suite(LAWS, RAN).verdicts) };
