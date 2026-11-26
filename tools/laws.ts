// Gate G4, the law suite: LAWS.md is executable (spec §14). Every law and rule
// names a check. A check resolves to the tests that say, in their names, which
// law or rule they cover and how strong their evidence is:
//
//   test("L1 [fixture]: a frame is not thenable …")
//   test("S3, S11 [fixture]: NULL is skipped …")
//
// `laws/L01-explicit-execution` is met by the tests that name L1, and
// `semantics/S01` by those that name S1. Only a test that ran and passed in
// this run counts, and only at the evidence it declares: a law recorded as
// `property` is not met by a `fixture` test. A law whose due milestone has been
// reached, and that is not checked at its recorded evidence, fails the gate.
//
// usage: node tools/laws.ts [--at M1A]     runs the tests, prints one line per law

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Weakest first (LAWS.md, "How to read a row"). */
export const EVIDENCE = ["review", "fixture", "property", "proof"] as const;
export type Evidence = (typeof EVIDENCE)[number];

/** In roadmap order (spec §15). */
export const MILESTONES = ["M0", "M1A", "M1B", "M1C", "M2", "M3", "M4", "M5"] as const;
export type Milestone = (typeof MILESTONES)[number];

/**
 * The milestone the repository is at. A law whose `Due` is this milestone or an
 * earlier one must be checked. Nothing in LAWS.md or the spec records this, so
 * it is recorded here; moving it back weakens the gate.
 */
export const CURRENT: Milestone = "M0";

export interface Law {
  readonly id: string;
  readonly kind: "law" | "rule";
  /** Every level the row records. `property, fixture` asks for one check at each. */
  readonly evidence: readonly Evidence[];
  readonly check: string;
  /** The law or rule whose tests the check id names. S22 is checked by L6's. */
  readonly target: string;
  /** The earliest milestone the `Due` cell names: the first by which a check must exist. */
  readonly due: Milestone;
  /** The cell as written, which may split the law across milestones. */
  readonly dueText: string;
}

export interface Verdict extends Law {
  /** Checked at no lower an evidence level than recorded, by tests that ran and passed. */
  readonly checked: boolean;
  /** The evidence of the passing tests that name it, strongest first. */
  readonly found: readonly Evidence[];
  readonly dueNow: boolean;
  readonly detail: string;
}

const rank = (evidence: Evidence): number => EVIDENCE.indexOf(evidence);
const strongestFirst = (levels: readonly Evidence[]): Evidence[] => [...levels].sort((a, b) => rank(b) - rank(a));
const isEvidence = (word: string): word is Evidence => (EVIDENCE as readonly string[]).includes(word);
const isMilestone = (word: string): word is Milestone => (MILESTONES as readonly string[]).includes(word);

/** `laws/L01-explicit-execution` names L1, and `semantics/S01` names S1. */
export function targetOf(check: string): string | undefined {
  const m = /^laws\/(L)0*(\d+)-[a-z0-9-]+$/.exec(check) ?? /^semantics\/(S)0*(\d+)$/.exec(check);
  return m ? `${m[1]}${m[2]}` : undefined;
}

/** Reads the two tables of LAWS.md. A row the gate cannot read is a problem, never a pass. */
export function parseLaws(text: string): { laws: Law[]; problems: string[] } {
  const laws: Law[] = [];
  const problems: string[] = [];
  for (const line of text.split("\n")) {
    if (!/^\| [LS]\d+ \|/.test(line)) continue;
    const cells = line.replace(/^\|\s*/, "").replace(/\s*\|\s*$/, "").split(/\s+\|\s+/);
    const id = cells[0]!;
    const kind = id.startsWith("L") ? "law" : "rule";
    // A law row is: id, for all, it holds, evidence, check, due. A rule row is: id, rule, check, due,
    // and its evidence is what the section says of every rule: "Each has fixtures".
    if (cells.length !== (kind === "law" ? 6 : 4)) {
      problems.push(`${id}: the row has ${cells.length} cells, not ${kind === "law" ? 6 : 4}`);
      continue;
    }
    const words = kind === "law" ? cells[3]!.split(/,\s*/) : ["fixture"];
    const evidence = words.filter(isEvidence);
    const check = cells.at(-2)!.replace(/^`|`$/g, "");
    const target = targetOf(check);
    const dueText = cells.at(-1)!;
    const named: string[] = dueText.match(/\bM\d[A-Z]?\b/g) ?? [];
    const milestones = named.filter(isMilestone);
    if (evidence.length !== words.length) problems.push(`${id}: evidence \`${cells[3]}\` is not among ${EVIDENCE.join(", ")}`);
    if (evidence.length && evidence.every((level) => level === "review")) problems.push(`${id}: no law may rest on review alone`);
    if (!target) problems.push(`${id}: check \`${check}\` is not laws/L<nn>-<name> or semantics/S<nn>`);
    if (target && kind === "law" && target !== id) problems.push(`${id}: its check \`${check}\` names ${target}`);
    if (!milestones.length || milestones.length !== named.length) problems.push(`${id}: due \`${dueText}\` names no milestone of ${MILESTONES.join(", ")}`);
    if (laws.some((law) => law.id === id)) problems.push(`${id}: more than one row`);
    if (!evidence.length || !target || !milestones.length) continue;
    const due = milestones.reduce((first, m) => (MILESTONES.indexOf(m) < MILESTONES.indexOf(first) ? m : first));
    laws.push({ id, kind, evidence, check, target, due, dueText });
  }
  for (const law of laws) if (!laws.some((other) => other.id === law.target)) problems.push(`${law.id}: its check names ${law.target}, which has no row`);
  if (!laws.length) problems.push("LAWS.md has no rows");
  return { laws, problems };
}

/** What a test's name declares: the laws and rules it covers, and its evidence. */
export function declared(name: string): { ids: string[]; evidence: Evidence } | { problem: string } | undefined {
  const label = /^([LS]\d+(?:, [LS]\d+)*)\b(?: \[([^\]]*)\])?/.exec(name);
  if (!label) return undefined;
  const [, ids, evidence] = label;
  if (evidence === undefined) return { problem: `"${name}" names ${ids} and declares no evidence: write \`${ids} [fixture]: …\` or \`${ids} [property]: …\`` };
  if (!isEvidence(evidence)) return { problem: `"${name}" declares evidence \`${evidence}\`, which is not among ${EVIDENCE.join(", ")}` };
  return { ids: ids!.split(", "), evidence };
}

/** The tests that ran, from the spec reporter's output: name, and whether it passed. A skipped or todo test did not run. */
export function parseRun(output: string): Map<string, boolean> {
  const ran = new Map<string, boolean>();
  for (const line of output.replace(/\u001b\[[0-9;]*m/g, "").split("\n")) {
    const m = /^\s*(✔|✖) (.+) \(\d+(?:\.\d+)?ms\)(.*)$/.exec(line);
    if (!m || /#\s*(SKIP|TODO)/i.test(m[3]!)) continue;
    ran.set(m[2]!, m[1] === "✔" && ran.get(m[2]!) !== false);
  }
  return ran;
}

/** Each law against the tests that ran. `at` is the milestone the repository is at. */
export function audit(laws: readonly Law[], ran: ReadonlyMap<string, boolean>, at: Milestone = CURRENT): { verdicts: Verdict[]; problems: string[] } {
  const problems: string[] = [];
  const passed = new Map<string, Evidence[]>();
  const failed = new Map<string, number>();
  for (const [name, ok] of ran) {
    const claim = declared(name);
    if (!claim) continue;
    if ("problem" in claim) {
      problems.push(claim.problem);
      continue;
    }
    for (const id of claim.ids) {
      if (!laws.some((law) => law.id === id)) problems.push(`"${name}" names ${id}, which has no row in LAWS.md`);
      else if (ok) passed.set(id, [...(passed.get(id) ?? []), claim.evidence]);
      else failed.set(id, (failed.get(id) ?? 0) + 1);
    }
  }
  const verdicts = laws.map((law): Verdict => {
    const found = strongestFirst(passed.get(law.target) ?? []);
    // One passing test for each recorded level, at that level or above, and no test counted twice.
    const wanted = strongestFirst(law.evidence);
    const checked = wanted.every((level, i) => found[i] !== undefined && rank(found[i]) >= rank(level));
    const dueNow = MILESTONES.indexOf(law.due) <= MILESTONES.indexOf(at);
    const broken = failed.get(law.target) ?? 0;
    const have = found.length ? [...new Set(found)].map((level) => `${level} ×${found.filter((f) => f === level).length}`).join(", ") : "";
    const detail = checked
      ? have
      : (found.length ? `has ${have}; recorded ${law.evidence.join(", ")}` : `no test that ran names ${law.target}`) + (broken ? `; ${broken} failed` : "");
    return { ...law, checked, found, dueNow, detail };
  });
  return { verdicts, problems };
}

/** One line per law. */
export function lines(verdicts: readonly Verdict[]): string[] {
  const width = (pick: (v: Verdict) => string): number => Math.max(...verdicts.map((v) => pick(v).length));
  const [id, evidence, check, due] = [width((v) => v.id), width((v) => v.evidence.join(", ")), width((v) => v.check), width((v) => v.due)];
  return verdicts.map((v) =>
    [(v.checked ? "checked" : v.dueNow ? "MISSING" : "pending").padEnd(7), v.id.padEnd(id), v.evidence.join(", ").padEnd(evidence), v.check.padEnd(check), `due ${v.due.padEnd(due)}`, v.detail].join("  "),
  );
}

export interface Suite {
  readonly ok: boolean;
  /** One line for the summary. */
  readonly note: string;
  /** One line per law, then what is wrong. */
  readonly report: string;
  readonly verdicts: readonly Verdict[];
}

/** The gate: LAWS.md against the output of a test run. */
export function suite(lawsText: string, testOutput: string, at: Milestone = CURRENT): Suite {
  const parsed = parseLaws(lawsText);
  const ran = parseRun(testOutput);
  const { verdicts, problems: claims } = audit(parsed.laws, ran, at);
  const problems = [...parsed.problems, ...claims];
  if (!ran.size) problems.push("no test ran, so no check can be resolved");
  const due = verdicts.filter((v) => v.dueNow);
  const missing = due.filter((v) => !v.checked);
  for (const v of missing) problems.push(`${v.id} is due at ${v.due} and is not checked at its recorded evidence (${v.evidence.join(", ")}): ${v.detail}`);
  const note = `${verdicts.filter((v) => v.checked).length} of ${verdicts.length} checked at their recorded evidence; at ${at}, ${due.length} due, ${missing.length} of them unchecked`;
  return { ok: problems.length === 0, note, report: [...lines(verdicts), ...(problems.length ? ["", ...problems] : [])].join("\n"), verdicts };
}

const root = new URL("../", import.meta.url);
export const readLaws = (): string => readFileSync(new URL("LAWS.md", root), "utf8");

/** Runs the tests, for when nothing else in this process has. */
export function runTests(): string {
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "test/*.test.ts"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  return `${result.stdout}${result.stderr}`;
}

if (import.meta.main) {
  const at = process.argv.includes("--at") ? process.argv[process.argv.indexOf("--at") + 1] : CURRENT;
  if (!at || !isMilestone(at)) throw new Error(`--at takes one of ${MILESTONES.join(", ")}`);
  const result = suite(readLaws(), runTests(), at);
  console.log(`${result.report}\n\nlaws: ${result.note}`);
  process.exit(result.ok ? 0 : 1);
}
