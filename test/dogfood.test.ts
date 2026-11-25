// The dogfood loop, pinned. Every question runs through chdf on a fixed picture
// of the repository, and what it sent and what came back are files under
// dogfood/golden/. So a pull request that changes the compiler, a lowering or
// the built surface shows its effect as a diff a person can read.
//
//   npm run golden     rewrites the files after an intended change

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { coverage } from "../dogfood/coverage.ts";
import { needs, workflowOf } from "../dogfood/export.ts";
import { fixture } from "../dogfood/fixture.ts";
import { questions } from "../dogfood/queries.ts";
import { ask, golden, load, render } from "../dogfood/report.ts";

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
const answers = questions.map((question) => ask(question, engine));

for (const answer of answers) {
  test(`question ${answer.id}: ${answer.asks}`, () => {
    assert.notEqual(answer.rung, 2, `it compiles and the engine refused it: ${answer.error}`);
    pinned(`${answer.id}.sql`, golden(answer));
  });
}

test("every golden file belongs to a question", () => {
  const known = new Set([...questions.map((q) => `${q.id}.sql`), "surface.txt"]);
  assert.deepEqual(readdirSync(dir).filter((name) => !known.has(name)), []);
  assert.equal(new Set(questions.map((q) => q.id)).size, questions.length, "question ids are unique");
});

test("the built surface: everything the contracts specify exists at run time", () => {
  const found = coverage();
  assert.deepEqual(found.missing, [], "the contracts name these and nothing is there; add them, or a stub that refuses with E-CAPABILITY");
  // One line per member. A pull request that builds something shows it here.
  pinned("surface.txt", `${found.members.map((m) => `${m.status.padEnd(9)} ${m.name}`).join("\n")}\n`);
});

test("the report renders from the answers", () => {
  const text = render(answers, coverage(), "Fixture.");
  assert.match(text, /\| M0 \| 2 \| 1 \| 3 \| 0 \| 6 \|/);
  assert.match(text, /questions answer/);
});

test("export: status comes from state, the doing label and open needs", () => {
  const status = Object.fromEntries((fixture.issues as { number: number; status: string; blocked_by: number }[]).map((i) => [i.number, i.status]));
  assert.equal(status[1], "done");
  assert.equal(status[3], "doing", "the doing label wins over readiness");
  assert.equal(status[4], "ready", "its only need is closed");
  assert.equal(status[7], "blocked", "it needs two open issues");
  assert.equal(status[12], undefined, "a pull request is not an issue");
  assert.equal(status[16], undefined, "the status issue is the report, not work");
  assert.deepEqual(needs("Some text.\n\nNeeds: #3, #14 and #5\n"), [3, 14, 5]);
  assert.deepEqual(needs("**Needs:** #7"), [7]);
  assert.deepEqual(needs("needs nothing in particular"), []);
  assert.deepEqual(needs(null), []);
});

test("export: a run is grouped by its workflow, not by a name that carries a run number", () => {
  assert.equal(workflowOf({ name: "ci", path: ".github/workflows/ci.yml" }), "ci");
  assert.equal(workflowOf({ name: "ci" }), "ci");
  assert.equal(workflowOf({ name: "npm_and_yarn in /. - Update #1731286604", path: "dynamic/dependabot/dependabot-updates" }), "dependabot-updates");
  const workflows = new Set((fixture.runs as { workflow: string }[]).map((run) => run.workflow));
  assert.deepEqual([...workflows].sort(), ["ci", "dependabot-updates", "dogfood"]);
});

test("the bootstrap backlog is well formed, and the exporter reads what the seed writes", async () => {
  const { seeds, labels, milestones } = await import("../tools/seed/backlog.ts");
  const { body, ordered } = await import("../tools/seed/seed.ts");
  const plan = ordered(seeds); // throws on a cycle or an unknown key
  assert.equal(new Set(seeds.map((s) => s.title)).size, seeds.length, "titles are unique: the seed matches issues by title");
  const numbers = new Map(plan.map((seed, i) => [seed.key, i + 1]));
  for (const seed of plan) {
    assert.ok(labels.some((label) => label.name === `kind:${seed.kind}`), `${seed.key}: its kind has a label`);
    assert.ok(!seed.milestone || milestones.some((m) => m.title === seed.milestone), `${seed.key}: its milestone exists`);
    const wanted = (seed.needs ?? []).map((key) => numbers.get(key));
    assert.deepEqual(needs(body(seed, numbers)), wanted, `${seed.key}: the Needs line round-trips`);
    assert.ok(wanted.every((n) => n! < numbers.get(seed.key)!), `${seed.key}: everything it needs is created first`);
  }
});
