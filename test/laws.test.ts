// The law suite (spec §14, gate G4): LAWS.md against the tests that ran. These
// tests drive tools/laws.ts with a small table and reporter output written here,
// and read the real LAWS.md once, to show the gate can read every row of it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { audit, declared, lines, parseLaws, parseRun, readLaws, suite, targetOf, CURRENT, MILESTONES, type Milestone } from "../tools/laws.ts";

const table = `
| L1 | frames | no request is made | fixture | \`laws/L01-explicit-execution\` | M1A |
| L3 | plans | rewrites preserve rows | property | \`laws/L03-rewrites-preserve\` | M1A |
| L6 | results | completeness is reported | fixture | \`laws/L06-completeness\` | M1C for the truncation probe, M3 for the overflow matrix |
| L15 | plans | compiling is a function | property, fixture | \`laws/L15-compile-is-a-function\` | M1A |
| S2 | Every sort emits explicit NULL placement. | \`semantics/S02\` | M1A |
| S22 | As L6. | \`laws/L06-completeness\` | M1C, M3 |
`;
const pass = (...names: string[]): string => names.map((name) => `✔ ${name} (1.5ms)`).join("\n");
const verdict = (run: string, id: string, at: Milestone = "M0") => suite(table, run, at).verdicts.find((v) => v.id === id)!;

test("§14 law suite: every row of LAWS.md is read, with its evidence, check and due milestone", () => {
  const { laws, problems } = parseLaws(readLaws());
  assert.deepEqual(problems, []);
  assert.equal(laws.filter((law) => law.kind === "law").length, 15);
  assert.equal(laws.filter((law) => law.kind === "rule").length, 26);
  const by = Object.fromEntries(laws.map((law) => [law.id, law]));
  assert.deepEqual(by["L13"]!.evidence, ["property", "fixture"]);
  assert.deepEqual(by["S1"]!.evidence, ["fixture"], "LAWS.md: each rule has fixtures");
  assert.equal(by["L6"]!.due, "M1C", "a law split across milestones is due at the first");
  assert.equal(by["S10"]!.due, "M2");
  assert.equal(by["S22"]!.target, "L6", "S22 is checked by L6's check");
  assert.ok(laws.every((law) => MILESTONES.indexOf(law.due) > MILESTONES.indexOf("M0")), "no law is due at M0");
});

test("§14 law suite: a row the gate cannot read is a failure, not a pass", () => {
  const bad = (row: string): string => parseLaws(`${table}${row}\n`).problems.join("\n");
  assert.match(bad("| L4 | a | b | hearsay | `laws/L04-codec-transparency` | M1C |"), /L4: evidence `hearsay`/);
  assert.match(bad("| L4 | a | b | review | `laws/L04-codec-transparency` | M1C |"), /review alone/);
  assert.match(bad("| L4 | a | b | fixture | `somewhere` | M1C |"), /L4: check `somewhere`/);
  assert.match(bad("| L4 | a | b | fixture | `laws/L05-lossless-numerics` | M1C |"), /names L5/);
  assert.match(bad("| L4 | a | b | fixture | `laws/L04-codec-transparency` | later |"), /names no milestone/);
  assert.match(bad("| L4 | a | b | fixture | `laws/L04-codec-transparency` | M9 |"), /names no milestone/);
  assert.match(bad("| S9 | a | `semantics/S09` |"), /3 cells/);
  assert.match(bad("| S9 | a | `semantics/S10` | M1A |"), /S10, which has no row/);
  assert.match(bad("| L1 | a | b | fixture | `laws/L01-explicit-execution` | M1A |"), /more than one row/);
  assert.equal(suite(`${table}| L4 | a | b | hearsay | \`laws/L04-codec-transparency\` | M1C |\n`, pass("anything")).ok, false);
  assert.equal(suite("", pass("anything")).ok, false, "no rows at all");
});

test("§14 law suite: a check id resolves to the tests that name its law or rule and declare their evidence", () => {
  assert.equal(targetOf("laws/L01-explicit-execution"), "L1");
  assert.equal(targetOf("semantics/S26"), "S26");
  assert.equal(targetOf("laws/L01"), undefined);
  assert.deepEqual(declared("S3, S11 [fixture]: NULL is skipped"), { ids: ["S3", "S11"], evidence: "fixture" });
  assert.equal(declared("golden: sort is explicit about NULLs (S2)"), undefined, "a mention is not a claim");
  assert.equal(declared("§10 alias hygiene"), undefined);
  assert.equal(verdict(pass("L1 [fixture]: a frame is not thenable"), "L1").checked, true);
  assert.equal(verdict(pass("S2 [fixture]: NULLs sort last"), "L1").checked, false);
  assert.equal(verdict(pass("L6 [fixture]: the truncation probe"), "S22").checked, true, "S22 is checked by L6's tests");
});

test("§14 law suite: a test that names a law with no evidence, unknown evidence or an unknown law fails the gate", () => {
  for (const [name, reason] of [
    ["L1: a frame is not thenable", /declares no evidence/],
    ["L1 [golden]: a frame is not thenable", /evidence `golden`/],
    ["L99 [fixture]: nothing", /L99, which has no row/],
  ] as const) {
    const result = suite(table, pass(name));
    assert.equal(result.ok, false, name);
    assert.match(result.report, reason);
  }
});

test("§14 law suite: only a test that ran and passed in this run counts", () => {
  const ran = parseRun(
    [
      "✔ L1 [fixture]: passes (0.7ms)",
      "✖ S2 [fixture]: fails (2ms)",
      "﹣ L3 [property]: skipped (0.1ms) # SKIP",
      "✔ L15 [fixture]: todo (0.1ms) # TODO",
      "  ✔ L6 [fixture]: nested (3ms)",
      "\u001b[32m✔ L15 [property]: coloured \u001b[90m(1ms)\u001b[39m\u001b[39m",
      "ℹ pass 3",
    ].join("\n"),
  );
  assert.deepEqual([...ran], [["L1 [fixture]: passes", true], ["S2 [fixture]: fails", false], ["L6 [fixture]: nested", true], ["L15 [property]: coloured", true]]);
  const { verdicts } = audit(parseLaws(table).laws, ran);
  assert.deepEqual(Object.fromEntries(verdicts.map((v) => [v.id, v.checked])), { L1: true, L3: false, L6: true, L15: false, S2: false, S22: true });
  assert.match(verdicts.find((v) => v.id === "S2")!.detail, /1 failed/);
  assert.equal(parseRun("✔ L1 [fixture]: a (1ms)\n✖ L1 [fixture]: a (1ms)").get("L1 [fixture]: a"), false, "one name that passed and failed did not pass");
  assert.equal(suite(table, "").ok, false, "a run with no tests resolves nothing");
});

test("§14 law suite: a law recorded as property is not satisfied by a fixture check", () => {
  assert.equal(verdict(pass("L3 [fixture]: one example"), "L3").checked, false);
  assert.match(verdict(pass("L3 [fixture]: one example"), "L3").detail, /has fixture ×1; recorded property/);
  assert.equal(verdict(pass("L3 [review]: someone read it"), "L3").checked, false);
  assert.equal(verdict(pass("L3 [property]: generated plans"), "L3").checked, true);
  assert.equal(verdict(pass("L3 [proof]: machine-checked"), "L3").checked, true, "stronger evidence than recorded is no lower");
  assert.equal(verdict(pass("L1 [review]: someone read it"), "L1").checked, false, "no law rests on review alone");
});

test("§14 law suite: a law recorded as property and fixture needs a check at each", () => {
  assert.equal(verdict(pass("L15 [fixture]: golden SQL"), "L15").checked, false);
  assert.equal(verdict(pass("L15 [property]: generated plans"), "L15").checked, false, "one test is not counted twice");
  assert.equal(verdict(pass("L15 [fixture]: golden SQL", "L15 [fixture]: more golden SQL"), "L15").checked, false);
  assert.equal(verdict(pass("L15 [property]: generated plans", "L15 [fixture]: golden SQL"), "L15").checked, true);
});

test("§14 law suite: the gate fails when a law due at the current milestone is not checked, and not before", () => {
  const run = pass("L1 [fixture]: a frame is not thenable", "L3 [fixture]: one example", "S2 [fixture]: NULLs sort last");
  assert.equal(CURRENT, "M0");
  assert.equal(suite(table, run, "M0").ok, true, "nothing is due at M0");
  const m1a = suite(table, run, "M1A");
  assert.equal(m1a.ok, false);
  assert.match(m1a.report, /L3 is due at M1A and is not checked at its recorded evidence \(property\)/);
  assert.match(m1a.report, /L15 is due at M1A .*no test that ran names L15/);
  assert.doesNotMatch(m1a.report, /L6 is due/);
  assert.match(suite(table, run, "M1C").report, /L6 is due at M1C/);
  assert.match(suite(table, run, "M1C").report, /L3 is due at M1A/, "due at an earlier milestone is still due");
  assert.match(suite(table, run, "M1C").report, /S22 is due at M1C/);
  const all = pass("L1 [fixture]: a", "L3 [property]: b", "L15 [property]: c", "L15 [fixture]: d", "S2 [fixture]: e", "L6 [fixture]: f");
  assert.equal(suite(table, all, "M5").ok, true);
});

test("§14 law suite: the gate prints one line per law, with its evidence, check, due milestone and what was found", () => {
  const result = suite(table, pass("L1 [fixture]: a frame is not thenable", "L3 [fixture]: one example"), "M1A");
  const printed = lines(result.verdicts);
  assert.equal(printed.length, 6);
  assert.deepEqual(printed.map((line) => line.split(/\s+/)[1]), ["L1", "L3", "L6", "L15", "S2", "S22"]);
  assert.match(printed[0]!, /^checked\s+L1\s+fixture\s+laws\/L01-explicit-execution\s+due M1A\s+fixture ×1$/);
  assert.match(printed[1]!, /^MISSING\s+L3\s+property\s+laws\/L03-rewrites-preserve\s+due M1A\s+has fixture ×1; recorded property$/);
  assert.match(printed[2]!, /^pending\s+L6\s+fixture\s+laws\/L06-completeness\s+due M1C\s+no test that ran names L6$/);
  assert.ok(result.report.startsWith(printed.join("\n")));
  assert.equal(result.note, "1 of 6 checked at their recorded evidence; at M1A, 4 due, 3 of them unchecked");
});
