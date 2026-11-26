// Gate G4, the law suite: LAWS.md is executable (spec §14). Every law and rule
// names a check. A check resolves to the tests that say, in their names, which
// law or rule they cover and how strong their evidence is:
//
//   test("L1 [fixture]: a frame is not thenable …")
//   test("S3, S11 [fixture]: NULL is skipped …")
//   test("L8/wire [property]: …")        the later part of a law that falls due in two
//
// `laws/L01-explicit-execution` is met by the tests that name L1, `semantics/S01`
// by those that name S1, and `laws/L08-no-splices/wire` by those that name
// L8/wire and by no other. Only a test that ran and passed in this run counts,
// and only at the evidence it declares: a law recorded as `property` is not met
// by a `fixture` test.
//
// The gate fails on three things (decisions/0024):
//   - a row due at or before the milestone LAWS.md records as closed, and not checked;
//   - a row that tools/laws-checked.txt says is checked, and is not (or the reverse);
//   - anything it cannot read: a row, a test's name, the record of the milestone.
//
// usage: node tools/laws.ts              runs the tests, prints one line per row
//        node tools/laws.ts --at M1A     the same, as if M1A were recorded as closed
//        node tools/laws.ts --pin        rewrites tools/laws-checked.txt to the rows checked now

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

/** Weakest first (LAWS.md, "How to read a row"). */
export const EVIDENCE = ["review", "fixture", "property", "proof"] as const;
export type Evidence = (typeof EVIDENCE)[number];

/** In roadmap order (spec §15). */
export const MILESTONES = ["M0", "M1A", "M1B", "M1C", "M2", "M3", "M4", "M5"] as const;
export type Milestone = (typeof MILESTONES)[number];

/** What LAWS.md records as the last milestone closed: a milestone, or none of them yet. */
export type Closed = Milestone | "none";

/** One row of LAWS.md: a law or a rule, or the later part of one that falls due in two. */
export interface Law {
  /** The row's id, which is what a test names: `L8`, or `L8/wire` for a later part. */
  readonly id: string;
  /** The law or rule the row belongs to: `L8` for both `L8` and `L8/wire`. */
  readonly law: string;
  /** What a later part is called: `wire`. Empty on a law's own row. */
  readonly part: string;
  readonly kind: "law" | "rule";
  /** Every level the row records. `property, fixture` asks for one check at each. */
  readonly evidence: readonly Evidence[];
  readonly check: string;
  /** The row whose tests the check id names. S22 is checked by L6's. */
  readonly target: string;
  /** The milestone that cannot be recorded as closed until this row is checked. */
  readonly due: Milestone;
  /** The cell as written, which may say what the part is. */
  readonly dueText: string;
  /** The statement cells as written. A later part repeats them. */
  readonly statement: string;
}

export interface Verdict extends Law {
  /** Checked at no lower an evidence level than recorded, by tests that ran and passed. */
  readonly checked: boolean;
  /** The evidence of the passing tests that name it, strongest first. */
  readonly found: readonly Evidence[];
  /** Due at or before the milestone recorded as closed, or the one asked about. */
  readonly dueNow: boolean;
  readonly detail: string;
}

const rank = (evidence: Evidence): number => EVIDENCE.indexOf(evidence);
const strongestFirst = (levels: readonly Evidence[]): Evidence[] => [...levels].sort((a, b) => rank(b) - rank(a));
const isEvidence = (word: string): word is Evidence => (EVIDENCE as readonly string[]).includes(word);
const isMilestone = (word: string): word is Milestone => (MILESTONES as readonly string[]).includes(word);
/** A milestone's place in the roadmap. `none` is before all of them. */
const place = (milestone: Closed): number => (milestone === "none" ? -1 : MILESTONES.indexOf(milestone));

/** A row id, and so what a test may name: `L8`, `S15`, `L8/wire`. */
const ID = "[LS]\\d+(?:/[a-z][a-z-]*)?";
const ROW = new RegExp(`^\\| (${ID}) \\|`);
const LABEL = new RegExp(`^(${ID}(?:, ${ID})*)(?![\\w/])(?: \\[([^\\]]*)\\])?`);

/** `laws/L01-explicit-execution` names L1, `semantics/S01` names S1, and `laws/L08-no-splices/wire` names L8/wire. */
export function targetOf(check: string): string | undefined {
  const m = /^laws\/(L)0*(\d+)-[a-z0-9-]+(\/[a-z][a-z-]*)?$/.exec(check) ?? /^semantics\/(S)0*(\d+)(\/[a-z][a-z-]*)?$/.exec(check);
  return m ? `${m[1]}${m[2]}${m[3] ?? ""}` : undefined;
}

/**
 * The one record of which milestones are done: the line of LAWS.md that reads
 * `**Last milestone closed: none.**`, or names a milestone. LAWS.md is under the
 * spec lock, so the line moves only with a decision record. Absent, repeated or
 * unreadable, it is a problem: the gate never assumes a milestone.
 */
export function closedIn(text: string): { closed?: Closed; problems: string[] } {
  const found = [...text.matchAll(/^\*\*Last milestone closed:\s*(.*?)\.?\*\*\s*$/gm)].map((m) => m[1]!);
  const how = `LAWS.md says it once, on a line of its own: \`**Last milestone closed: none.**\`, or one of ${MILESTONES.join(", ")} in place of none`;
  if (found.length !== 1) return { problems: [`the last milestone closed is recorded ${found.length} times. ${how}`] };
  const word = found[0]!;
  if (word !== "none" && !isMilestone(word)) return { problems: [`the last milestone closed is recorded as \`${word}\`. ${how}`] };
  return { closed: word, problems: [] };
}

/** Reads the two tables of LAWS.md and its record of the last milestone closed. What the gate cannot read is a problem, never a pass. */
export function parseLaws(text: string): { laws: Law[]; closed?: Closed; problems: string[] } {
  const laws: Law[] = [];
  const record = closedIn(text);
  const problems: string[] = [...record.problems];
  for (const line of text.split("\n")) {
    const id = ROW.exec(line)?.[1];
    if (!id) continue;
    const cells = line.replace(/^\|\s*/, "").replace(/\s*\|\s*$/, "").split(/\s+\|\s+/);
    const [law = id, part = ""] = id.split("/");
    const kind = id.startsWith("L") ? "law" : "rule";
    // A law row is: id, for all, it holds, evidence, check, due. A rule row is: id, rule, evidence, check, due.
    const width = kind === "law" ? 6 : 5;
    if (cells.length !== width) {
      problems.push(`${id}: the row has ${cells.length} cells, not ${width}`);
      continue;
    }
    const written = cells.at(-3)!;
    const words = written.split(/,\s*/);
    const evidence = words.filter(isEvidence);
    const check = cells.at(-2)!.replace(/^`|`$/g, "");
    const target = targetOf(check);
    const dueText = cells.at(-1)!;
    const named: string[] = dueText.match(/\bM\d[A-Z]?\b/g) ?? [];
    const milestones = named.filter(isMilestone);
    const statement = cells.slice(1, -3).join(" | ");
    if (evidence.length !== words.length) problems.push(`${id}: evidence \`${written}\` is not among ${EVIDENCE.join(", ")}`);
    if (evidence.length && evidence.every((level) => level === "review")) problems.push(`${id}: no law may rest on review alone`);
    if (!target) problems.push(`${id}: check \`${check}\` is not laws/L<nn>-<name> or semantics/S<nn>, with /<part> for a later part`);
    if (target && kind === "law" && target.split("/")[0] !== law) problems.push(`${id}: its check \`${check}\` names ${target}`);
    else if (target && (target.split("/")[1] ?? "") !== part) problems.push(`${id}: its check \`${check}\` names ${target.includes("/") ? `the part of ${target}` : "no part"}, and the row is ${part ? `the part \`${part}\`` : "not a part"}`);
    if (!milestones.length || milestones.length !== named.length) problems.push(`${id}: due \`${dueText}\` names no milestone of ${MILESTONES.join(", ")}`);
    else if (milestones.length > 1) problems.push(`${id}: due \`${dueText}\` names ${milestones.length} milestones. A row has one: the later part takes a row of its own, \`${law}/<part>\``);
    if (laws.some((other) => other.id === id)) problems.push(`${id}: more than one row`);
    if (!evidence.length || !target || milestones.length !== 1 || named.length !== 1) continue;
    const due = milestones[0]!;
    const whole = laws.find((other) => other.id === law);
    if (part && !whole) problems.push(`${id}: a later part follows the row of ${law}, and there is none above it`);
    if (part && whole && whole.statement !== statement) problems.push(`${id}: a later part repeats the statement of ${law} word for word, and this one differs`);
    if (part && whole && place(due) <= place(whole.due)) problems.push(`${id}: a later part is due after ${law} (${whole.due}), and this one is due ${due}`);
    laws.push({ id, law, part, kind, evidence, check, target, due, dueText, statement });
  }
  for (const law of laws) if (!laws.some((other) => other.id === law.target)) problems.push(`${law.id}: its check names ${law.target}, which has no row`);
  if (!laws.length) problems.push("LAWS.md has no rows");
  return { laws, ...(record.closed ? { closed: record.closed } : {}), problems };
}

/** What a test's name declares: the rows it covers, and its evidence. */
export function declared(name: string): { ids: string[]; evidence: Evidence } | { problem: string } | undefined {
  const label = LABEL.exec(name);
  // A name that starts as a claim and does not read as one is a mistake, never a test that is silently not counted.
  if (!label) return /^[LS]\d+[\w/]/.test(name) ? { problem: `"${name}" starts like a law or rule and is not one: write \`L8 [fixture]: …\`, or \`L8/wire [fixture]: …\` for a later part` } : undefined;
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

/** Each row against the tests that ran. `closed` is the last milestone closed, or the one asked about. */
export function audit(laws: readonly Law[], ran: ReadonlyMap<string, boolean>, closed: Closed = "none"): { verdicts: Verdict[]; problems: string[] } {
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
    // By the row's own id and no other: a test that names L8 says nothing of L8/wire.
    const found = strongestFirst(passed.get(law.target) ?? []);
    // One passing test for each recorded level, at that level or above, and no test counted twice.
    const wanted = strongestFirst(law.evidence);
    const checked = wanted.every((level, i) => found[i] !== undefined && rank(found[i]) >= rank(level));
    const dueNow = place(law.due) <= place(closed);
    const broken = failed.get(law.target) ?? 0;
    const have = found.length ? [...new Set(found)].map((level) => `${level} ×${found.filter((f) => f === level).length}`).join(", ") : "";
    const detail = checked
      ? have
      : (found.length ? `has ${have}; recorded ${law.evidence.join(", ")}` : `no test that ran names ${law.target}`) + (broken ? `; ${broken} failed` : "");
    return { ...law, checked, found, dueNow, detail };
  });
  return { verdicts, problems };
}

/** One line per row. */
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
  /** One line per row, then what is wrong. */
  readonly report: string;
  readonly verdicts: readonly Verdict[];
}

export interface Asked {
  /** As if this milestone were recorded as closed, in place of what LAWS.md records. */
  readonly at?: Milestone;
  /** The rows pinned as checked (tools/laws-checked.txt). Left out, nothing is compared. */
  readonly pinned?: readonly string[];
}

/** The gate: LAWS.md against the output of a test run. */
export function suite(lawsText: string, testOutput: string, asked: Asked = {}): Suite {
  const parsed = parseLaws(lawsText);
  const ran = parseRun(testOutput);
  const closed = asked.at ?? parsed.closed ?? "none";
  const { verdicts, problems: claims } = audit(parsed.laws, ran, closed);
  const problems = [...parsed.problems, ...claims];
  if (!ran.size) problems.push("no test ran, so no check can be resolved");
  const due = verdicts.filter((v) => v.dueNow);
  const missing = due.filter((v) => !v.checked);
  for (const v of missing) problems.push(`${v.id} is due at ${v.due} and is not checked at its recorded evidence (${v.evidence.join(", ")}): ${v.detail}`);
  if (asked.pinned) {
    // Spec §14: CI fails when a law's evidence level drops, whether or not the law is due yet.
    for (const id of asked.pinned) {
      const v = verdicts.find((row) => row.id === id);
      if (!v) problems.push(`${id} is pinned as checked (${PIN}) and has no row in LAWS.md`);
      else if (!v.checked) problems.push(`${id} was checked (${PIN}) and is no longer, at its recorded evidence (${v.evidence.join(", ")}): ${v.detail}`);
    }
    const unpinned = verdicts.filter((v) => v.checked && !asked.pinned!.includes(v.id)).map((v) => v.id);
    if (unpinned.length) problems.push(`${unpinned.join(", ")} ${unpinned.length > 1 ? "are" : "is"} checked and not pinned, so a later drop would go unseen: npm run laws -- --pin, and commit ${PIN}`);
  }
  const when = asked.at ? `if ${asked.at} were closed` : `last milestone closed: ${parsed.closed ?? "unreadable"}`;
  const note = `${verdicts.filter((v) => v.checked).length} of ${verdicts.length} rows checked at their recorded evidence; ${when}, ${due.length} due, ${missing.length} of them unchecked`;
  return { ok: problems.length === 0, note, report: [...lines(verdicts), ...(problems.length ? ["", ...problems] : [])].join("\n"), verdicts };
}

const root = new URL("../", import.meta.url);
export const readLaws = (): string => readFileSync(new URL("LAWS.md", root), "utf8");

/** The pin: the rows that are checked, one id to a line. A row leaves it only when a person means it to. */
export const PIN = "tools/laws-checked.txt";
export const parsePinned = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
export const readPinned = (): string[] => parsePinned(readFileSync(new URL(PIN, root), "utf8"));
export const renderPinned = (verdicts: readonly Verdict[]): string =>
  [
    "# The rows of LAWS.md that are checked at their recorded evidence, as the `laws` gate found them.",
    "# The gate fails when a row here is no longer checked, and when a checked row is not here (decisions/0024).",
    "# Generated: npm run laws -- --pin. A line added is a law newly checked. A line removed is a law that",
    "# lost its check: say why in the pull request, as for a golden file.",
    ...verdicts.filter((v) => v.checked).map((v) => v.id),
    "",
  ].join("\n");

/** Runs the tests, for when nothing else in this process has. */
export function runTests(): string {
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "test/*.test.ts"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  return `${result.stdout}${result.stderr}`;
}

if (import.meta.main) {
  const at = process.argv.includes("--at") ? process.argv[process.argv.indexOf("--at") + 1] : undefined;
  if (process.argv.includes("--at") && (!at || !isMilestone(at))) throw new Error(`--at takes one of ${MILESTONES.join(", ")}`);
  if (process.argv.includes("--pin")) {
    const was = readPinned();
    const { verdicts } = suite(readLaws(), runTests());
    const now = verdicts.filter((v) => v.checked).map((v) => v.id);
    writeFileSync(new URL(PIN, root), renderPinned(verdicts));
    const [added, removed] = [now.filter((id) => !was.includes(id)), was.filter((id) => !now.includes(id))];
    console.log(`${PIN}: ${now.length} rows checked; added ${added.join(", ") || "none"}; removed ${removed.join(", ") || "none"}. Read the diff before you commit it.`);
    process.exit(0);
  }
  const result = suite(readLaws(), runTests(), { ...(at && isMilestone(at) ? { at } : {}), pinned: readPinned() });
  console.log(`${result.report}\n\nlaws: ${result.note}`);
  process.exit(result.ok ? 0 : 1);
}
