// The law suite (spec §14, gate G4): LAWS.md against the tests that ran. These
// tests drive tools/laws.ts with a small table and reporter output written here,
// and read the real LAWS.md, to show the gate can read every row of it and that
// moving its record of the last milestone closed is what turns the gate red.

import assert from "node:assert/strict";
import { test } from "node:test";
import { audit, closedIn, declared, lines, parseLaws, parsePinned, parseRun, readLaws, readPinned, renderPinned, suite, targetOf, MILESTONES, type Milestone } from "../tools/laws.ts";
import { PROTECTED, verdict as lock } from "../tools/speclock.ts";

const table = `
**Last milestone closed: none.**

| L1 | frames | no request is made | fixture | \`laws/L01-explicit-execution\` | M1A |
| L3 | plans | rewrites preserve rows | property | \`laws/L03-rewrites-preserve\` | M1A |
| L6 | results | completeness is reported | fixture | \`laws/L06-completeness\` | M1C for the truncation probe |
| L6/overflow | results | completeness is reported | fixture | \`laws/L06-completeness/overflow\` | M3 for the overflow matrix |
| L15 | plans | compiling is a function | property, fixture | \`laws/L15-compile-is-a-function\` | M1A |
| S2 | Every sort emits explicit NULL placement. | fixture | \`semantics/S02\` | M1A |
| S22 | As L6. | fixture | \`laws/L06-completeness\` | M1C |
| S22/overflow | As L6. | fixture | \`laws/L06-completeness/overflow\` | M3 |
`;
const pass = (...names: string[]): string => names.map((name) => `✔ ${name} (1.5ms)`).join("\n");
const verdict = (run: string, id: string, at?: Milestone) => suite(table, run, at ? { at } : {}).verdicts.find((v) => v.id === id)!;
/** A copy of a LAWS.md in which the record of the last milestone closed has moved. */
const closing = (text: string, milestone: string): string => text.replace("**Last milestone closed: none.**", `**Last milestone closed: ${milestone}.**`);

test("§14 law suite: every row of LAWS.md is read, with its evidence, check and due milestone", () => {
  const { laws, problems, closed } = parseLaws(readLaws());
  assert.deepEqual(problems, []);
  assert.equal(closed, "none", "M0 is in progress");
  const own = laws.filter((law) => !law.part);
  assert.equal(own.filter((law) => law.kind === "law").length, 15);
  assert.equal(own.filter((law) => law.kind === "rule").length, 27);
  const by = Object.fromEntries(laws.map((law) => [law.id, law]));
  assert.deepEqual(by["L13"]!.evidence, ["property", "fixture"]);
  assert.equal(by["S10"]!.due, "M2");
  assert.equal(by["S22"]!.target, "L6", "S22 is checked by L6's check");
  assert.ok(laws.every((law) => MILESTONES.indexOf(law.due) > MILESTONES.indexOf("M0")), "no law is due at M0");
});

test("§14 law suite: a rule's evidence is what its Evidence column says, and the column is required", () => {
  const { laws } = parseLaws(readLaws());
  const rules = laws.filter((law) => law.kind === "rule");
  assert.ok(rules.every((rule) => rule.evidence.join() === "fixture"), "LAWS.md: every rule row records fixture");
  // The column is read, not assumed: a rule recorded as property is not met by a fixture test.
  const stronger = table.replace("| S2 | Every sort emits explicit NULL placement. | fixture |", "| S2 | Every sort emits explicit NULL placement. | property |");
  assert.deepEqual(parseLaws(stronger).laws.find((law) => law.id === "S2")!.evidence, ["property"]);
  assert.equal(suite(stronger, pass("S2 [fixture]: NULLs sort last")).verdicts.find((v) => v.id === "S2")!.checked, false);
  assert.equal(verdict(pass("S2 [fixture]: NULLs sort last"), "S2").checked, true);
  // The row as it was before the column existed is unreadable, and so is a problem.
  assert.match(parseLaws(`${table}| S9 | Join keys merge. | \`semantics/S09\` | M1A |\n`).problems.join("\n"), /S9: the row has 4 cells, not 5/);
  assert.match(parseLaws(`${table}| S9 | Join keys merge. | hearsay | \`semantics/S09\` | M1A |\n`).problems.join("\n"), /S9: evidence `hearsay`/);
});

test("§14 law suite: a row the gate cannot read is a failure, not a pass", () => {
  const bad = (row: string): string => parseLaws(`${table}${row}\n`).problems.join("\n");
  assert.match(bad("| L4 | a | b | hearsay | `laws/L04-codec-transparency` | M1C |"), /L4: evidence `hearsay`/);
  assert.match(bad("| L4 | a | b | review | `laws/L04-codec-transparency` | M1C |"), /review alone/);
  assert.match(bad("| L4 | a | b | fixture | `somewhere` | M1C |"), /L4: check `somewhere`/);
  assert.match(bad("| L4 | a | b | fixture | `laws/L05-lossless-numerics` | M1C |"), /names L5/);
  assert.match(bad("| L4 | a | b | fixture | `laws/L04-codec-transparency` | later |"), /names no milestone/);
  assert.match(bad("| L4 | a | b | fixture | `laws/L04-codec-transparency` | M9 |"), /names no milestone/);
  assert.match(bad("| S9 | a | fixture | `semantics/S09` |"), /4 cells/);
  assert.match(bad("| S9 | a | fixture | `semantics/S10` | M1A |"), /S10, which has no row/);
  assert.match(bad("| L1 | a | b | fixture | `laws/L01-explicit-execution` | M1A |"), /more than one row/);
  assert.equal(suite(`${table}| L4 | a | b | hearsay | \`laws/L04-codec-transparency\` | M1C |\n`, pass("anything")).ok, false);
  assert.equal(suite("**Last milestone closed: none.**", pass("anything")).ok, false, "no rows at all");
});

test("§14 law suite: a check id resolves to the tests that name its law or rule and declare their evidence", () => {
  assert.equal(targetOf("laws/L01-explicit-execution"), "L1");
  assert.equal(targetOf("semantics/S26"), "S26");
  assert.equal(targetOf("laws/L08-no-splices/wire"), "L8/wire");
  assert.equal(targetOf("semantics/S15/buckets"), "S15/buckets");
  assert.equal(targetOf("laws/L01"), undefined);
  assert.deepEqual(declared("S3, S11 [fixture]: NULL is skipped"), { ids: ["S3", "S11"], evidence: "fixture" });
  assert.deepEqual(declared("L15 [property]: equal inputs give equal bytes"), { ids: ["L15"], evidence: "property" });
  assert.deepEqual(declared("L8/wire, S15 [fixture]: an instant on the wire"), { ids: ["L8/wire", "S15"], evidence: "fixture" });
  assert.equal(declared("golden: sort is explicit about NULLs (S2)"), undefined, "a mention is not a claim");
  assert.equal(declared("§10 alias hygiene"), undefined);
  assert.equal(declared("Laws are read"), undefined);
  assert.equal(verdict(pass("L1 [fixture]: a frame is not thenable"), "L1").checked, true);
  assert.equal(verdict(pass("S2 [fixture]: NULLs sort last"), "L1").checked, false);
  assert.equal(verdict(pass("L6 [fixture]: the truncation probe"), "S22").checked, true, "S22 is checked by L6's tests");
});

test("§14 law suite: a test that names a law with no evidence, unknown evidence, an unknown law or a part that is not one fails the gate", () => {
  for (const [name, reason] of [
    ["L1: a frame is not thenable", /declares no evidence/],
    ["L1 [golden]: a frame is not thenable", /evidence `golden`/],
    ["L99 [fixture]: nothing", /L99, which has no row/],
    ["L1/wire [fixture]: a part LAWS.md does not have", /L1\/wire, which has no row/],
    ["L6/Overflow [fixture]: a part that is misspelt", /starts like a law or rule and is not one/],
    ["L6b [fixture]: a suffix is not a part", /starts like a law or rule and is not one/],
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
  assert.deepEqual(Object.fromEntries(verdicts.map((v) => [v.id, v.checked])), { L1: true, L3: false, L6: true, "L6/overflow": false, L15: false, S2: false, S22: true, "S22/overflow": false });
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

test("§14 law suite: the last milestone closed is read from LAWS.md, once, and never assumed", () => {
  assert.deepEqual(closedIn("**Last milestone closed: none.**"), { closed: "none", problems: [] });
  assert.deepEqual(closedIn("a line\n\n**Last milestone closed: M1A.**\n\nanother"), { closed: "M1A", problems: [] });
  assert.match(closedIn("no such line").problems.join(), /recorded 0 times/);
  assert.match(closedIn("**Last milestone closed: M1A.**\n**Last milestone closed: none.**").problems.join(), /recorded 2 times/);
  assert.match(closedIn("**Last milestone closed: M9.**").problems.join(), /recorded as `M9`/);
  assert.match(closedIn("**Last milestone closed: soon.**").problems.join(), /recorded as `soon`/);
  assert.match(closedIn("Prose that says **Last milestone closed: M5.** in passing").problems.join(), /recorded 0 times/, "the record is a line of its own");
  // A LAWS.md with no readable record fails the gate, whatever its rows say.
  const all = pass("L1 [fixture]: a", "L3 [property]: b", "L15 [property]: c", "L15 [fixture]: d", "S2 [fixture]: e", "L6 [fixture]: f", "L6/overflow [fixture]: g");
  assert.equal(suite(table, all).ok, true);
  assert.equal(suite(table.replace("**Last milestone closed: none.**", ""), all).ok, false);
  assert.equal(suite(closing(table, "M9"), all).ok, false);
  // The record is in a file only a decision record may change (tools/speclock.ts).
  assert.ok(PROTECTED.includes("LAWS.md"));
  assert.equal(lock(["LAWS.md"]).ok, false, "moving the milestone with no decision record fails the spec lock");
  assert.equal(lock(["LAWS.md", "decisions/0099-m1a-is-closed.md"]).ok, true);
});

test("§14 law suite: the gate fails when a row due at or before the last milestone closed is not checked, and not before", () => {
  const run = pass("L1 [fixture]: a frame is not thenable", "L3 [fixture]: one example", "S2 [fixture]: NULLs sort last");
  assert.equal(suite(table, run).ok, true, "none is closed, so nothing is due");
  assert.equal(suite(closing(table, "M0"), run).ok, true, "no law is due at M0");
  const m1a = suite(closing(table, "M1A"), run);
  assert.equal(m1a.ok, false);
  assert.match(m1a.report, /L3 is due at M1A and is not checked at its recorded evidence \(property\)/);
  assert.match(m1a.report, /L15 is due at M1A .*no test that ran names L15/);
  assert.doesNotMatch(m1a.report, /L6 is due/);
  assert.deepEqual(m1a.verdicts.filter((v) => v.dueNow && !v.checked).map((v) => v.id), ["L3", "L15"], "exactly the rows due there");
  const m1c = suite(closing(table, "M1C"), run).report;
  assert.match(m1c, /L6 is due at M1C/);
  assert.match(m1c, /L3 is due at M1A/, "due at an earlier milestone is still due");
  assert.match(m1c, /S22 is due at M1C/);
  assert.doesNotMatch(m1c, /L6\/overflow is due/);
  // --at asks the same question of a milestone that is not closed yet.
  assert.equal(suite(table, run, { at: "M1A" }).report, m1a.report);
  const all = pass("L1 [fixture]: a", "L3 [property]: b", "L15 [property]: c", "L15 [fixture]: d", "S2 [fixture]: e", "L6 [fixture]: f", "L6/overflow [fixture]: g");
  assert.equal(suite(closing(table, "M5"), all).ok, true);
});

test("§14 law suite: moving the recorded milestone forward in a copy of LAWS.md fails the gate on exactly the rows due there", () => {
  const real = readLaws();
  const { laws } = parseLaws(real);
  // A run in which every row is checked but three: one due at M1A, one at M1C and one at M2.
  const unchecked = new Set(["L7", "L5", "S16"]);
  const run = pass(...laws.filter((law) => law.id === law.target && !unchecked.has(law.id)).flatMap((law) => law.evidence.map((level, i) => `${law.id} [${level}]: test ${i}`)));
  const failing = (text: string): string[] => suite(text, run).verdicts.filter((v) => v.dueNow && !v.checked).map((v) => v.id);
  assert.equal(suite(real, run).ok, true, "as recorded today, nothing is due");
  assert.equal(suite(closing(real, "M0"), run).ok, true);
  assert.deepEqual(failing(closing(real, "M1A")), ["L7"]);
  assert.deepEqual(failing(closing(real, "M1B")), ["L7"]);
  assert.deepEqual(failing(closing(real, "M1C")), ["L5", "L7"]);
  assert.deepEqual(failing(closing(real, "M2")), ["L5", "L7", "S16"]);
  assert.equal(suite(closing(real, "M1A"), run).ok, false);
  assert.match(suite(closing(real, "M1A"), run).report, /L7 is due at M1A and is not checked/);
  assert.match(suite(closing(real, "M1A"), run).note, /last milestone closed: M1A, \d+ due, 1 of them unchecked/);
});

test("§14 law suite: a check that falls due in two parts is two rows, and the later part is not met by the earlier part's check", () => {
  const { laws } = parseLaws(readLaws());
  const parts = laws.filter((law) => law.part).map((law) => [law.id, law.check, law.due]);
  assert.deepEqual(parts, [
    ["L6/overflow", "laws/L06-completeness/overflow", "M3"],
    ["L8/wire", "laws/L08-no-splices/wire", "M1C"],
    ["L12/time", "laws/L12-roles-closed/time", "M2"],
    ["L14/observed", "laws/L14-known-values/observed", "M3"],
    ["S15/buckets", "semantics/S15/buckets", "M2"],
    ["S22/overflow", "laws/L06-completeness/overflow", "M3"],
  ]);
  const by = Object.fromEntries(laws.map((law) => [law.id, law]));
  assert.deepEqual(["L6", "L8", "L12", "L14", "S15", "S22"].map((id) => by[id]!.due), ["M1C", "M1A", "M1A", "M1A", "M1A", "M1C"]);
  for (const part of laws.filter((law) => law.part)) {
    assert.equal(part.statement, by[part.law]!.statement, `${part.id} states ${part.law}, word for word`);
    assert.deepEqual(part.evidence, by[part.law]!.evidence, `${part.id} records no weaker evidence than ${part.law}`);
  }
  // The earlier part's tests check the earlier row and nothing of the later one.
  const early = pass("L6 [fixture]: the truncation probe");
  assert.equal(verdict(early, "L6").checked, true);
  assert.equal(verdict(early, "L6/overflow").checked, false);
  assert.equal(verdict(early, "S22/overflow").checked, false);
  assert.match(verdict(early, "L6/overflow").detail, /no test that ran names L6\/overflow/);
  const late = pass("L6/overflow [fixture]: every overflow mode set to break");
  assert.equal(verdict(late, "L6/overflow").checked, true);
  assert.equal(verdict(late, "S22/overflow").checked, true);
  assert.equal(verdict(late, "L6").checked, false, "nor is the earlier part met by the later one's");
  // So the later milestone cannot close on the earlier check.
  const most = pass("L1 [fixture]: a", "L3 [property]: b", "L15 [property]: c", "L15 [fixture]: d", "S2 [fixture]: e", "L6 [fixture]: f");
  assert.equal(suite(closing(table, "M2"), most).ok, true);
  assert.deepEqual(suite(closing(table, "M3"), most).verdicts.filter((v) => v.dueNow && !v.checked).map((v) => v.id), ["L6/overflow", "S22/overflow"]);
});

test("§14 law suite: a row with two milestones, or a later part that is not its law's, is unreadable", () => {
  const bad = (row: string): string => parseLaws(`${table}${row}\n`).problems.join("\n");
  assert.match(bad("| L8 | a | b | property | `laws/L08-no-splices` | M1A, and M1C on the wire |"), /L8: due .* names 2 milestones\. A row has one: the later part takes a row of its own, `L8\/<part>`/);
  assert.match(bad("| S15 | a | fixture | `semantics/S15` | M1A for ranges, M2 for buckets |"), /S15: due .* names 2 milestones/);
  const l8 = "| L8 | a | b | property | `laws/L08-no-splices` | M1A |\n";
  assert.deepEqual(parseLaws(`${table}${l8}| L8/wire | a | b | property | \`laws/L08-no-splices/wire\` | M1C on the wire |\n`).problems, []);
  assert.match(bad("| L8/wire | a | b | property | `laws/L08-no-splices/wire` | M1C |"), /a later part follows the row of L8, and there is none above it/);
  assert.match(bad(`${l8}| L8/wire | a | something weaker | property | \`laws/L08-no-splices/wire\` | M1C |`), /L8\/wire: a later part repeats the statement of L8 word for word/);
  assert.match(bad(`${l8}| L8/wire | a | b | property | \`laws/L08-no-splices/wire\` | M1A |`), /L8\/wire: a later part is due after L8 \(M1A\), and this one is due M1A/);
  assert.match(bad(`${l8}| L8/wire | a | b | property | \`laws/L08-no-splices\` | M1C |`), /L8\/wire: its check `laws\/L08-no-splices` names no part, and the row is the part `wire`/);
  assert.match(bad(`${l8}| L8/wire | a | b | property | \`laws/L08-no-splices/plan\` | M1C |`), /L8\/wire: its check .* names the part of L8\/plan/);
  assert.match(bad("| L8 | a | b | property | `laws/L08-no-splices/wire` | M1A |"), /L8: its check .* names the part of L8\/wire, and the row is not a part/);
});

test("§14 law suite: a row that was checked and is no longer fails the gate, due or not", () => {
  const before = pass("L1 [fixture]: a frame is not thenable", "L3 [property]: generated plans", "S2 [fixture]: NULLs sort last");
  const pinned = parsePinned(renderPinned(suite(table, before).verdicts));
  assert.deepEqual(pinned, ["L1", "L3", "S2"]);
  assert.equal(suite(table, before, { pinned }).ok, true);
  // L3's property test is gone and a fixture test stands in for it. Nothing is due, and the gate fails all the same.
  const dropped = suite(table, pass("L1 [fixture]: a frame is not thenable", "L3 [fixture]: one example", "S2 [fixture]: NULLs sort last"), { pinned });
  assert.equal(dropped.ok, false);
  assert.match(dropped.report, /L3 was checked \(tools\/laws-checked\.txt\) and is no longer, at its recorded evidence \(property\): has fixture ×1; recorded property/);
  assert.equal(suite(table, pass("L1 [fixture]: a frame is not thenable", "L3 [property]: generated plans"), { pinned }).ok, false, "a test removed");
  // A row newly checked is pinned in the same change, or its later drop would go unseen.
  const more = suite(table, `${before}\n${pass("L6 [fixture]: the truncation probe")}`, { pinned });
  assert.equal(more.ok, false);
  assert.match(more.report, /L6, S22 are checked and not pinned.*npm run laws -- --pin/);
  assert.match(suite(table, before, { pinned: [...pinned, "L99"] }).report, /L99 is pinned as checked .* and has no row/);
  assert.equal(suite(table, before).ok, true, "with no pin given, nothing is compared");
  // The committed pin names rows of LAWS.md, each once.
  const ids = parseLaws(readLaws()).laws.map((law) => law.id);
  const real = readPinned();
  assert.deepEqual(real.filter((id) => !ids.includes(id)), []);
  assert.equal(new Set(real).size, real.length);
});

test("§14 law suite: the gate prints one line per row, with its evidence, check, due milestone and what was found", () => {
  const result = suite(table, pass("L1 [fixture]: a frame is not thenable", "L3 [fixture]: one example"), { at: "M1A" });
  const printed = lines(result.verdicts);
  assert.equal(printed.length, 8);
  assert.deepEqual(printed.map((line) => line.split(/\s+/)[1]), ["L1", "L3", "L6", "L6/overflow", "L15", "S2", "S22", "S22/overflow"]);
  assert.match(printed[0]!, /^checked\s+L1\s+fixture\s+laws\/L01-explicit-execution\s+due M1A\s+fixture ×1$/);
  assert.match(printed[1]!, /^MISSING\s+L3\s+property\s+laws\/L03-rewrites-preserve\s+due M1A\s+has fixture ×1; recorded property$/);
  assert.match(printed[2]!, /^pending\s+L6\s+fixture\s+laws\/L06-completeness\s+due M1C\s+no test that ran names L6$/);
  assert.match(printed[3]!, /^pending\s+L6\/overflow\s+fixture\s+laws\/L06-completeness\/overflow\s+due M3 \s+no test that ran names L6\/overflow$/);
  assert.ok(result.report.startsWith(printed.join("\n")));
  assert.equal(result.note, "1 of 8 rows checked at their recorded evidence; if M1A were closed, 4 due, 3 of them unchecked");
  assert.equal(suite(table, pass("L1 [fixture]: a")).note, "1 of 8 rows checked at their recorded evidence; last milestone closed: none, 0 due, 0 of them unchecked");
});
