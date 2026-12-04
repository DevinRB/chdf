// Pinned dogfood test suite. Every query runs through chdf against a static
// repository fixture, and compiled SQL plus results are pinned in dogfood/golden/.
// Compiler, lowering, or surface changes show up as readable diffs.
//
//   npm run golden     regenerate golden files after an intentional change

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { canonicalize, connect, loadPlan, planHash } from "../src/index.ts";
import { coverage, line, waiting, type Member } from "../dogfood/coverage.ts";
import { blockersOf, ciOf, closes, GitHubError, needs, shape, withBlockers, workflowOf } from "../dogfood/export.ts";
import { fixture, NOW } from "../dogfood/fixture.ts";
import { model } from "../dogfood/model.ts";
import { questions } from "../dogfood/queries.ts";
import { ask, golden, load, render, type Answer } from "../dogfood/report.ts";
import { DATABASE, annotations, semantics, spec } from "../dogfood/tables.ts";
import { COMMITTED, asCommitted, committed, dogfoodTypes, pull } from "../tools/pull.ts";

const dir = new URL("../dogfood/golden/", import.meta.url).pathname;
const update = process.env["UPDATE_GOLDEN"] === "1";
mkdirSync(dir, { recursive: true });

function pinned(name: string, actual: string): void {
  const path = `${dir}${name}`;
  if (update || !existsSync(path)) {
    assert.ok(update, `${name} is not pinned yet. Run: npm run golden`);
    writeFileSync(path, actual);
    return;
  }
  assert.equal(actual, readFileSync(path, "utf8"), `${name} changed. If that is intended: npm run golden`);
}

const engine = load(fixture);
const answers: Answer[] = [];
for (const question of questions) answers.push(await ask(question, engine, NOW));

for (const answer of answers) {
  test(`question ${answer.id}: ${answer.asks}`, () => {
    assert.notEqual(answer.rung, 2, `compiled SQL was rejected by ClickHouse: ${answer.error}`);
    pinned(`${answer.id}.sql`, golden(answer));
  });
}

test("D1 [fixture]: embedded ClickHouse implements Transport and every answering query runs via collect() at rung 4", async () => {
  const answering = answers.filter((a) => a.rung >= 3);
  assert.ok(answering.length >= 16, `expected >= 16 answering questions, got ${answering.length}`);
  for (const answer of answering) {
    assert.equal(answer.rung, 4, `${answer.id} should answer at rung 4 (native), got ${answer.rung}`);
  }
  const snapshot = committed(COMMITTED.dogfood);
  const conn = await connect({ url: "http://embedded.invalid", transport: engine.transport(), snapshot });
  try {
    assert.ok(conn.capabilities.serverVersion.length > 0);
    const validated = questions.find((q) => q.id === "closing-validated")!.frame();
    const table = await conn.attach(validated as never).collect();
    assert.equal(table.numRows, 2);
    assert.equal(table.meta.complete, true);
    assert.equal(table.meta.ledger.laws.every((l) => !l.pending), true, "runtime checks ran and resolved pending laws");
    const arrowBytes = await conn.attach(validated as never).toArrow();
    assert.ok(arrowBytes.byteLength > 0);
  } finally {
    await conn.disconnect();
  }
});

test("L11 [fixture]: every query plan round-trips through canonical bytes with the same planHash", () => {
  let loaded = 0;
  for (const answer of answers) {
    if (answer.rung === 1) {
      assert.equal(answer.planHash, undefined, `${answer.id} does not build, so it has no plan`);
      continue;
    }
    const plan = questions.find((q) => q.id === answer.id)!.frame().toIR();
    const bytes = canonicalize(plan);
    // Queries calling ClickHouse server functions must allow-list those names when loading safely (L11).
    const allowFunctions = [...bytes.matchAll(/"fn":"(\w+)"/g)].map((m) => m[1]!);
    const back = loadPlan(bytes, { mode: "safe", allowFunctions });
    assert.equal(canonicalize(back), bytes, answer.id);
    assert.equal(planHash(back), answer.planHash, answer.id);
    assert.match(golden(answer), new RegExp(`^-- plan ${planHash(plan)}$`, "m"), answer.id);
    loaded++;
  }
  assert.ok(loaded >= 12, `${loaded} questions have a plan`);
});

test("committed dogfood catalog snapshot and generated types match a fresh pull from embedded ClickHouse", () => {
  // Verify the committed catalog snapshot matches a fresh metadata pull from the tables created by dogfood/tables.ts.
  const snapshot = committed(COMMITTED.dogfood);
  const fresh = pull(engine, [DATABASE], { pulledAt: snapshot.pulledAt, stats: false, annotations, semantics });
  assert.deepEqual(asCommitted(fresh, snapshot), snapshot, "dogfood/catalog.json is stale. Run: node tools/pull.ts");
  assert.equal(readFileSync(COMMITTED.dogfoodTypes, "utf8"), dogfoodTypes(snapshot), "dogfood/catalog.d.ts is stale. Run: node tools/pull.ts");
  // Confirm the offline model matches the snapshot version and table/column declarations.
  assert.equal(model.catalogVersion, snapshot.catalogVersion);
  assert.deepEqual(Object.keys(model.db), [DATABASE]);
  assert.deepEqual(Object.keys(model.db.chdf).sort(), Object.keys(spec).sort());
  for (const [name, columns] of Object.entries(spec)) {
    const pulled = snapshot.tables.find((table) => table.table === name)!;
    assert.deepEqual(pulled.columns.map((column) => [column.name, column.typeText, column.comment]), Object.entries(columns).map(([column, declared]: [string, { text: string; comment?: string }]) => [column, declared.text, declared.comment]), name);
  }
  // Annotated value lists produce declared domains; Enum columns produce closed domains.
  const kind = snapshot.tables.find((table) => table.table === "issues")!.columns.find((column) => column.name === "kind")!;
  assert.deepEqual(kind.domain, { list: { standing: "declared", sources: ["annotation"], values: ["package", "experiment", "decision", "friction", "bug"].map((value) => ({ value })) } });
  // Values outside a declared (non-closed) domain still compile, but trigger A-VALUE-OUTSIDE from advise() (S25).
  const odd = model.db.chdf.issues.filter((r) => r.kind.eq("chore"));
  assert.deepEqual(odd.advise().map((advice) => advice.code), ["A-VALUE-OUTSIDE"]);
  assert.deepEqual(questions.find((q) => q.id === "friction")!.frame().sql().sql.includes("friction"), false, "value must be parameterized, not interpolated");
});

test("every golden file belongs to a question", () => {
  const known = new Set([...questions.map((q) => `${q.id}.sql`), "surface.txt"]);
  assert.deepEqual(readdirSync(dir).filter((name) => !known.has(name)), []);
  assert.equal(new Set(questions.map((q) => q.id)).size, questions.length, "question ids are unique");
});

test("built surface: every contract member exists at runtime and matches golden/surface.txt", () => {
  const found = coverage();
  assert.deepEqual(found.missing, [], "contract members missing at runtime; implement them or add an E-CAPABILITY stub");
  // One line per contract member; unbuilt members must map to their owning package issue.
  pinned("surface.txt", `${found.members.map(line).join("\n")}\n`);
  for (const member of found.members) assert.equal(member.waits === undefined, member.status === "built", member.name);
});

test("report renders tables, catalog info, and law coverage from query answers", () => {
  const text = render(answers, coverage(), "Fixture.");
  assert.match(text, /\| milestone \| done \| doing \| ready \| blocked \| dropped \| total \|\n[^\n]*\n\| M0 \| 3 \| 2 \| 4 \| 0 \| 1 \| 10 \|/);
  assert.match(text, /questions answer/);
  // Offline `info()` output from the catalog snapshot: closed/declared domains, roles, and comments (§4.4).
  assert.match(text, /## The data\n\n[^\n]*\n\n### issues\n\n\| column \| type \| roles \| domain \| comment \|\n[^\n]*\n\| number \| UInt32 \| entityKey \|  \|  \|/);
  assert.match(text, /\| kind \| LowCardinality\(String\) \| dimension \| declared: package, experiment, decision, friction, bug \| From the kind:\* label\. \|/);
  assert.match(text, /### runs\n\n[^\n]*\n[^\n]*\n\| id \| UInt64 \| tieBreakSeq \|/);
  assert.match(text, /### LAWS\.md coverage by due milestone\n\n\| due \| checked \| rows \|\n[^\n]*\n\| M1A \| 3 \| 5 \|\n\| M1C \| 0 \| 1 \|\n\| M2 \| 0 \| 1 \|\n\| Total \| 3 \| 7 \|/);
  const closingFrame = questions.find((q) => q.id === "closing")!.frame();
  assert.deepEqual(closingFrame.advise(), [], "closing join has zero A-FANOUT advisories via uniqueKeys (#195)");
  assert.ok(closingFrame.ledger().entries.some((e) => e.source === "uniqueKeys"), "closing ledger records uniqueKeys assumption");
});

test("WAITS mapping stays in sync with built members in both directions", () => {
  const members: Member[] = [
    { group: "Frame verbs", name: "Frame.filter", status: "built" },
    { group: "Frame verbs", name: "Frame.roles", status: "specified" },
    { group: "Results", name: "Table.rows", status: "specified" },
    { group: "Results", name: "Table.col", status: "specified" },
  ];
  const held = waiting(members, [[29, "A7", ["Frame.roles"]], [42, "W2", ["Table.*"]]]);
  assert.deepEqual(held.map((m) => m.waits), [undefined, { issue: 29, package: "A7" }, { issue: 42, package: "W2" }, { issue: 42, package: "W2" }]);
  // Every unbuilt contract member must be assigned to a tracking issue.
  assert.throws(() => waiting(members, [[42, "W2", ["Table.*"]]]), /Frame\.roles is not built, and nothing says which package builds it/);
  // Implemented members must be removed from WAITS.
  assert.throws(() => waiting(members, [[29, "A7", ["Frame.roles", "Frame.filter"]], [42, "W2", ["Table.*"]]]), /Frame\.filter is built, and is still listed as waiting for #29/);
  assert.throws(() => waiting([...members, { group: "Results", name: "Table.meta", status: "built" }], [[29, "A7", ["Frame.roles"]], [42, "W2", ["Table.*"]]]), /Table\.meta is built, and is still listed as waiting for #42: name the members of Table that wait one by one/);
  // Each WAITS entry must reference a real contract member at most once.
  assert.throws(() => waiting(members, [[29, "A7", ["Frame.roles", "Frame.role"]], [42, "W2", ["Table.*"]]]), /Frame\.role is listed as waiting for #29, and the contracts name no such member/);
  assert.throws(() => waiting(members, [[29, "A7", ["Frame.roles"]], [42, "W2", ["Table.*"]], [44, "W4", ["Table.rows"]]]), /Table\.rows is listed as waiting for #42 and for #44/);
});

test("export: unbuilt members include their owning package and tracking issue state", () => {
  const rows = Object.fromEntries((fixture.members as { name: string; built: boolean; package: string; issue: number | null; issue_state: string | null }[]).map((m) => [m.name, m]));
  assert.deepEqual(rows["Frame.filter"], { name: "Frame.filter", area: "Frame verbs", built: true, package: "", issue: null, issue_state: null });
  assert.deepEqual([rows["Frame.roles"]!.package, rows["Frame.roles"]!.issue, rows["Frame.roles"]!.issue_state], ["A6", 8, "open"]);
  assert.equal(rows["Table.detach"]!.issue_state, "closed", "#2 is closed: member was left unbuilt");
  assert.equal(rows["toLocal"]!.issue_state, "unknown", "#99 was not found in exported issues");
  // The report renders this as a table with GitHub auto-linked issue references.
  const text = render(answers, coverage(), "Fixture.");
  assert.match(text, /### Unbuilt contract members by package\n\n\| package \| issue \| issue_state \| members \|\n[^\n]*\n\| B3 \| #2 \| closed \| 1 \|\n\| A6 \| #8 \| open \| 2 \|\n\| E4 \| #19 \| open \| 1 \|\n\| M5 \| #99 \| unknown \| 1 \|/);
});

test("export: issue status is derived from state, doing label, and open blockers", () => {
  const status = Object.fromEntries((fixture.issues as { number: number; status: string; blocked_by: number }[]).map((i) => [i.number, i.status]));
  assert.equal(status[1], "done");
  assert.equal(status[3], "doing", "doing label overrides ready");
  assert.equal(status[4], "ready", "only blocker is closed");
  assert.equal(status[7], "blocked", "two open blockers");
  assert.equal(status[18], "dropped", "closed as not_planned maps to dropped");
  assert.equal(status[19], "ready", "dropped blockers do not block");
  assert.equal(status[20], "done");
  assert.equal(status[21], "blocked", "GitHub blocked-by relation counts as a blocker");
  const blockedBy = Object.fromEntries((fixture.issues as { number: number; blocked_by: number }[]).map((i) => [i.number, i.blocked_by]));
  assert.equal(blockedBy[21], 1, "one of two linked blockers is open");
  assert.equal(blockedBy[7], 2, "duplicate body and relation blockers count once");
  assert.equal(status[12], undefined, "pull requests are excluded from issues");
  assert.equal(status[16], undefined, "status issue is excluded from work items");
  assert.deepEqual(needs("Some text.\n\nNeeds: #3, #14 and #5\n"), [3, 14, 5]);
  assert.deepEqual(needs("**Needs:** #7"), [7]);
  assert.deepEqual(needs("needs nothing in particular"), []);
  assert.deepEqual(needs(null), []);
});

test("export: workflow runs group by workflow path rather than per-run display names", () => {
  assert.equal(workflowOf({ name: "ci", path: ".github/workflows/ci.yml" }), "ci");
  assert.equal(workflowOf({ name: "ci" }), "ci");
  assert.equal(workflowOf({ name: "npm_and_yarn in /. - Update #1731286604", path: "dynamic/dependabot/dependabot-updates" }), "dependabot-updates");
  const workflows = new Set((fixture.runs as { workflow: string }[]).map((run) => run.workflow));
  assert.deepEqual([...workflows].sort(), ["ci", "dependabot-updates", "dogfood"]);
});

const row = (id: string, number: string): Record<string, string | null> | undefined => answers.find((a) => a.id === id)?.rows?.find((r) => r["number"] === number);

test("report formats issue and PR numbers as #n for GitHub auto-linking", () => {
  const text = render(answers, coverage(), "Fixture.");
  assert.match(text, /### Ready to pick up\n\n\| number \|[^\n]*\n[^\n]*\n\| #4 \| E2: Codecs \|/);
  assert.match(text, /\| #3 \| E1: Namespaces and completion \| M0 \| ada \| #14 \| false \|/, "closing PR is also formatted as #n");
  assert.match(text, /\| #17 \| E3: The type table \| M0 \| grace \|  \| true \|/, "missing PR renders as empty cell, not #");
  assert.doesNotMatch(text, /\| #\d+ \| #?\d+ \| \d+ \| #/, "count columns are not formatted as references");
});

test("question doing: shows assignee, linked PR, and staleness relative to the provided timestamp", async () => {
  assert.deepEqual({ ...row("doing", "3") }, { number: "3", title: "E1: Namespaces and completion", milestone: "M0", assignee: "ada", pull: "14", stale: "false" }, "PR activity yesterday keeps claim fresh");
  assert.deepEqual({ ...row("doing", "17") }, { number: "17", title: "E3: The type table", milestone: "M0", assignee: "grace", pull: null, stale: "true" }, "four days with no activity");
  // Staleness is computed from the timestamp passed to sql({ now }), not from a wall clock.
  const earlier = await ask(questions.find((q) => q.id === "doing")!, engine, "2026-11-23T12:00:00Z");
  assert.deepEqual(earlier.rows?.map((r) => r["stale"]), ["false", "false"], "two days after last activity nothing is stale");
  // Relative time stays parameterized in SQL using the passed timestamp (§11.3, #79).
  assert.match(earlier.sql ?? "", /< \{_chdf_ago0:DateTime64\(9, 'UTC'\)\}/);
  assert.deepEqual(earlier.params?.at(-1), { name: "_chdf_ago0", type: "DateTime64(9, 'UTC')", value: "1795176000000000000" });
});

test("question open-pulls: lists open PRs with linked issue, age, and CI status", () => {
  const rows = answers.find((a) => a.id === "open-pulls")?.rows ?? [];
  assert.deepEqual(rows.map((r) => [r["number"], r["closes"], r["hours_open"], r["ci"]]), [["14", "3", "26", "pending"], ["22", null, "50", "failing"], ["23", "4", "4", "passing"]]);
  // #50, #250: open-pulls computes hours_open via now().dt.diff(created_at, 'h').round(2) from raw timestamps (no precomputed hours_open in pulls).
  const openPullsSql = answers.find((a) => a.id === "open-pulls")?.sql ?? "";
  assert.match(openPullsSql, /_chdf_now:DateTime64\(9, 'UTC'\)/);
  assert.match(openPullsSql, /roundBankers\(/);
  assert.equal("hours_open" in ((fixture.pulls as Record<string, unknown>[])[0] ?? {}), false, "pulls export no longer precomputes hours_open");
  assert.equal("closed_at" in ((fixture.pulls as Record<string, unknown>[])[0] ?? {}), true, "pulls export carries raw closed_at");
});

test("question open-work: formats #n ref via str.concat and ci/review round metrics to <= 2 decimals (#60, #77)", () => {
  const workRows = answers.find((a) => a.id === "open-work")?.rows ?? [];
  assert.deepEqual(workRows.slice(0, 4).map((r) => [r["kind"], r["ref"], r["number"]]), [
    ["pull", "#23", "23"],
    ["pull", "#14", "14"],
    ["pull", "#22", "22"],
    ["issue", "#3", "3"],
  ]);
  const text = render(answers, coverage(), "Fixture.");
  assert.match(text, /\| ci \| 6 \| 2 \| 55\.17 \| 68 \| 70 \|/, "ci mean_s is rounded to 2 decimal places");
  const atMostTwoDecimals = (v: string | null | undefined): boolean => v == null || /^-?\d+(?:\.\d{1,2})?$/.test(v);
  for (const r of answers.find((a) => a.id === "ci")?.rows ?? []) {
    assert.ok(atMostTwoDecimals(r["mean_s"]), `ci.mean_s has >2 decimals: ${r["mean_s"]}`);
    assert.ok(atMostTwoDecimals(r["p95_s"]), `ci.p95_s has >2 decimals: ${r["p95_s"]}`);
  }
  for (const r of answers.find((a) => a.id === "review")?.rows ?? []) {
    assert.ok(atMostTwoDecimals(r["median_hours"]), `review.median_hours has >2 decimals: ${r["median_hours"]}`);
    assert.ok(atMostTwoDecimals(r["slowest_hours"]), `review.slowest_hours has >2 decimals: ${r["slowest_hours"]}`);
  }
});

test("question closed: returns issues closed in the last seven days (done or dropped)", () => {
  const rows = answers.find((a) => a.id === "closed")?.rows ?? [];
  assert.deepEqual(rows.map((r) => [r["number"], r["status"], r["pull"]]), [["10", "done", null], ["18", "dropped", null], ["2", "done", "13"], ["1", "done", "12"]]);
  assert.equal(row("closed", "20"), undefined, "closed 11 days before fixture timestamp");
});

test("questions plan and friction: dropped issues are excluded from done and fixed counts", () => {
  const m0 = answers.find((a) => a.id === "plan")?.rows?.find((r) => r["milestone"] === "M0");
  assert.deepEqual([m0?.["done"], m0?.["dropped"], m0?.["total"]], ["3", "1", "10"]);
  assert.deepEqual(answers.find((a) => a.id === "friction")?.rows, [{ found: "3", fixed: "1", dropped: "1", open: "1" }], "#24 closed as not_planned counts as dropped, not fixed");
});

test("export: closes() parses GitHub closing keywords from PR bodies", () => {
  assert.deepEqual(closes("Closes #67"), [67]);
  assert.deepEqual(closes("This fixes #3 and resolves: #5.\n\nCLOSED #8"), [3, 5, 8]);
  assert.deepEqual(closes("See #4. Related to #9. Encloses #2? No: disclosed #2"), [], "mentions and substring matches are ignored");
  assert.deepEqual(closes("Closes other/repo#4"), [], "cross-repo references are ignored");
  assert.deepEqual(closes(null), []);
});

test("export: ciOf() aggregates the latest run per workflow on the head commit", () => {
  const run = (id: number, name: string, conclusion: string | null, created_at: string, head_sha = "abc") => ({ id, name, event: "pull_request", conclusion, status: conclusion ? "completed" : "in_progress", created_at, updated_at: created_at, head_sha });
  assert.equal(ciOf("abc", []), "none");
  assert.equal(ciOf(undefined, [run(1, "ci", "success", "2026-11-24T10:00:00Z")]), "none");
  assert.equal(ciOf("abc", [run(1, "ci", "success", "2026-11-24T10:00:00Z", "other")]), "none", "runs on other commits are ignored");
  assert.equal(ciOf("abc", [run(1, "ci", "success", "2026-11-24T10:00:00Z")]), "passing");
  assert.equal(ciOf("abc", [run(1, "ci", "failure", "2026-11-24T10:00:00Z"), run(2, "ci", "success", "2026-11-24T11:00:00Z")]), "passing", "newer run of same workflow supersedes earlier run");
  assert.equal(ciOf("abc", [run(1, "ci", "success", "2026-11-24T10:00:00Z"), run(2, "ci", null, "2026-11-24T11:00:00Z")]), "pending");
  assert.equal(ciOf("abc", [run(1, "ci", "success", "2026-11-24T10:00:00Z"), run(2, "lint", "failure", "2026-11-24T09:00:00Z"), run(3, "docs", null, "2026-11-24T11:00:00Z")]), "failing", "any failed workflow yields failing");
  assert.equal(ciOf("abc", [run(1, "ci", "timed_out", "2026-11-24T10:00:00Z")]), "failing");
  assert.equal(ciOf("abc", [run(1, "ci", "cancelled", "2026-11-24T10:00:00Z"), run(2, "lint", "skipped", "2026-11-24T10:00:00Z")]), "none");
});

// Minimal payloads matching GitHub REST schemas for issues, PRs, workflow runs, and blocked_by dependencies.
test("export: shape() extracts assignees, closing PRs, and last activity from GitHub REST fields", () => {
  const repository_url = "https://api.github.com/repos/o/r";
  const issue = (number: number, more: object = {}) => ({ number, title: `issue ${number}`, state: "open", state_reason: null, body: null, repository_url, created_at: "2026-11-20T12:00:00Z", updated_at: "2026-11-21T12:00:00Z", closed_at: null, labels: [{ id: 1, name: "doing" }], assignee: null, assignees: [], milestone: null, ...more });
  const pull = (number: number, body: string, more: object = {}) => ({ number, title: `pull ${number}`, state: "open", body, created_at: "2026-11-22T12:00:00Z", updated_at: "2026-11-24T12:00:00Z", merged_at: null, closed_at: null, head: { sha: `sha${number}`, ref: "b" }, ...more });
  const rows = shape(
    {
      issues: [
        issue(1, { assignee: { login: "ada", id: 7 }, assignees: [{ login: "ada", id: 7 }, { login: "bob", id: 8 }] }),
        issue(2, { assignees: [{ login: "bob", id: 8 }] }),
        issue(3),
        issue(4, { state: "closed", state_reason: "completed", closed_at: "2026-11-23T12:00:00Z" }),
        issue(5, { state: "closed", state_reason: "duplicate", closed_at: "2026-11-23T12:00:00Z" }),
        issue(6, { state: "closed", state_reason: null, closed_at: "2026-11-23T12:00:00Z" }),
      ],
      pulls: [
        pull(10, "Closes #1"),
        pull(11, "Closes #1", { updated_at: "2026-11-25T08:00:00Z" }),
        pull(12, "Fixes #2", { state: "closed", closed_at: "2026-11-23T12:00:00Z" }),
        pull(13, "Fixes #4", { state: "closed", merged_at: "2026-11-23T10:00:00Z", closed_at: "2026-11-23T10:00:00Z" }),
        pull(14, "Fixes #4 again", { state: "closed", merged_at: "2026-11-23T11:00:00Z", closed_at: "2026-11-23T11:00:00Z" }),
      ],
      runs: [{ id: 1, name: "ci", path: ".github/workflows/ci.yml", event: "pull_request", status: "completed", conclusion: "success", head_sha: "sha11", created_at: "2026-11-25T08:00:00Z", run_started_at: "2026-11-25T08:00:00Z", updated_at: "2026-11-25T08:01:00Z" }],
    },
    Date.parse("2026-11-25T12:00:00Z") / 1000,
  );
  const issues = Object.fromEntries((rows.issues as { number: number; assignee: string; pull: number | null; active_at: number; status: string }[]).map((i) => [i.number, i]));
  const at = (iso: string): number => Date.parse(iso) / 1000;
  assert.deepEqual([issues[1]!.assignee, issues[2]!.assignee, issues[3]!.assignee], ["ada", "bob", ""]);
  assert.equal(issues[1]!.pull, 11, "picks newer open PR");
  assert.equal(issues[1]!.active_at, at("2026-11-25T08:00:00Z"), "open PR updates count as claim activity");
  assert.equal(issues[2]!.pull, null, "unmerged closed PR does not close an issue");
  assert.equal(issues[2]!.active_at, at("2026-11-21T12:00:00Z"));
  assert.equal(issues[4]!.pull, 14, "picks most recently merged PR");
  assert.deepEqual([issues[4]!.status, issues[5]!.status, issues[6]!.status], ["done", "dropped", "done"], "duplicate maps to dropped; null state_reason maps to done");
  const pulls = Object.fromEntries((rows.pulls as { number: number; closes: number | null; ci: string; state: string }[]).map((p) => [p.number, p]));
  assert.deepEqual([pulls[11]!.closes, pulls[11]!.ci, pulls[10]!.ci, pulls[12]!.state], [1, "passing", "none", "closed"]);
});

test("export: GitHub blocked-by relations count as open blockers across repositories", () => {
  const repository_url = "https://api.github.com/repos/o/r";
  const issue = (number: number, more: object = {}) => ({ number, title: `issue ${number}`, state: "open", body: "", repository_url, created_at: "2026-11-20T12:00:00Z", labels: [], ...more });
  const blocker = (number: number, state: string, url = repository_url) => ({ id: number, number, state, state_reason: state === "open" ? null : "completed", repository_url: url, title: "b" });
  const rows = shape(
    {
      issues: [issue(1), issue(2, { state: "closed", state_reason: "not_planned" }), issue(3, { body: "Needs: #1, #2" }), issue(4), issue(5), issue(6, { labels: ["doing"] })],
      pulls: [],
      runs: [],
      blockedBy: {
        3: [blocker(1, "open"), blocker(2, "closed")],
        4: [blocker(1, "open", "https://api.github.com/repos/o/elsewhere"), blocker(1, "open")],
        5: [blocker(2, "closed"), blocker(9, "closed", "https://api.github.com/repos/o/elsewhere")],
        6: [blocker(1, "open")],
      },
    },
    0,
  );
  const issues = Object.fromEntries((rows.issues as { number: number; status: string; blocked_by: number }[]).map((i) => [i.number, [i.status, i.blocked_by]]));
  assert.deepEqual(issues[3], ["blocked", 1], "#1 listed twice counts once; dropped #2 does not block");
  assert.deepEqual(issues[4], ["blocked", 2], "#1 in this repo and #1 in another repo are distinct blockers");
  assert.deepEqual(issues[5], ["ready", 0], "closed blockers do not block");
  assert.deepEqual(issues[6], ["doing", 1], "doing label takes precedence");
});

test("export: blockersOf() queries only eligible issues and treats 404/410 as empty", async () => {
  const issue = (number: number, more: object = {}) => ({ number, title: "t", state: "open", created_at: "2026-11-20T12:00:00Z", labels: [], ...more });
  const summary = (blocked_by: number, total_blocked_by: number) => ({ issue_dependencies_summary: { blocked_by, blocking: 0, total_blocked_by, total_blocking: 0 } });
  const listed = [issue(1, summary(0, 0)), issue(2, summary(1, 2)), issue(3, summary(0, 1)), issue(4), issue(5, { ...summary(1, 1), state: "closed" }), issue(6, { ...summary(1, 1), pull_request: {} })];
  assert.deepEqual(withBlockers(listed, 60), [2, 3, 4], "skips issues reporting zero blockers; queries issues with missing summary");
  assert.deepEqual(withBlockers(listed, 2), [2, 3], "respects concurrency cap");

  const asked: string[] = [];
  const api = (status: number | unknown[]) => async (path: string) => {
    asked.push(path);
    if (typeof status === "number") throw new GitHubError(status, path);
    return status;
  };
  assert.deepEqual(await blockersOf(7, api([{ number: 1, state: "open" }])), [{ number: 1, state: "open" }]);
  assert.deepEqual(asked, ["issues/7/dependencies/blocked_by?per_page=100"]);
  assert.deepEqual(await blockersOf(7, api(404)), [], "404 treated as unsupported endpoint");
  assert.deepEqual(await blockersOf(7, api(410)), []);
  await assert.rejects(blockersOf(7, api(403)), /GitHub 403/, "auth errors propagate");
  await assert.rejects(blockersOf(7, api(500)), /GitHub 500/);
});
