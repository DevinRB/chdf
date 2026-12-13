// Gate G4 (law suite): verifies LAWS.md against live test runs (spec §14).
// Each row in LAWS.md names a check ID that resolves to passing tests whose
// names declare the law/rule IDs and evidence level:
//
//   test("L1 [fixture]: ...")
//   test("S3, S11 [fixture]: ...")
//   test("L8/wire [property]: ...")      // split milestone part of a law
//
// `laws/L01-explicit-execution` maps to L1, `semantics/S01` to S1, and
// `laws/L08-no-splices/wire` to L8/wire. Only passing tests from the current
// run count, and evidence must meet or exceed the level required in LAWS.md.
//
// The gate fails when (decisions/0024):
//   - a row due at or before the last closed milestone is not passing;
//   - a row pinned in tools/laws-checked.txt regresses, or a passing row is unpinned;
//   - any row, test prefix, or milestone header in LAWS.md is malformed.
//
// Usage: node tools/laws.ts              run tests and audit LAWS.md
//        node tools/laws.ts --at M1A     audit as if M1A were closed
//        node tools/laws.ts --pin        update tools/laws-checked.txt from current passing laws

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

/** Evidence levels ordered weakest to strongest (LAWS.md). */
export const EVIDENCE = ["review", "fixture", "property", "proof"] as const;
export type Evidence = (typeof EVIDENCE)[number];

/** Milestones in roadmap order (spec §15). */
export const MILESTONES = ["M0", "M1A", "M1B", "M1C", "M2", "M3", "M4", "M5", "M6"] as const;
export type Milestone = (typeof MILESTONES)[number];

/** Value of "Last milestone closed" in LAWS.md. */
export type Closed = Milestone | "none";

/** A single row from LAWS.md (a law, a semantic rule, or a split-milestone part). */
export interface Law {
  /** Row ID referenced by test names (e.g. `L8` or `L8/wire`). */
  readonly id: string;
  /** Base law or rule ID (`L8` for both `L8` and `L8/wire`). */
  readonly law: string;
  /** Part suffix for split-milestone rows (`wire`), or empty string for base rows. */
  readonly part: string;
  readonly kind: "law" | "rule";
  /** Required evidence levels (e.g. `property, fixture` requires one check at each). */
  readonly evidence: readonly Evidence[];
  readonly check: string;
  /** Row ID whose tests satisfy this check (e.g. S22 delegates to L6). */
  readonly target: string;
  /** Milestone that cannot close until this row passes. */
  readonly due: Milestone;
  /** Raw Due cell text. */
  readonly dueText: string;
  /** Statement cells as written; split rows must repeat the base statement verbatim. */
  readonly statement: string;
}

export interface Verdict extends Law {
  /** True when passing tests meet or exceed all required evidence levels. */
  readonly checked: boolean;
  /** Evidence levels of passing tests matching this target, strongest first. */
  readonly found: readonly Evidence[];
  /** True when due at or before the closed/target milestone. */
  readonly dueNow: boolean;
  readonly detail: string;
}

const rank = (evidence: Evidence): number => EVIDENCE.indexOf(evidence);
const strongestFirst = (levels: readonly Evidence[]): Evidence[] => [...levels].sort((a, b) => rank(b) - rank(a));
const isEvidence = (word: string): word is Evidence => (EVIDENCE as readonly string[]).includes(word);
const isMilestone = (word: string): word is Milestone => (MILESTONES as readonly string[]).includes(word);
/** Milestone index in roadmap order (`none` sorts before M0). */
const place = (milestone: Closed): number => (milestone === "none" ? -1 : MILESTONES.indexOf(milestone));

/** Pattern for row IDs (`L8`, `S15`, `L8/wire`). */
const ID = "[LS]\\d+(?:/[a-z][a-z-]*)?";
const ROW = new RegExp(`^\\| (${ID}) \\|`);
const LABEL = new RegExp(`^(${ID}(?:, ${ID})*)(?![\\w/])(?: \\[([^\\]]*)\\])?`);

/** Maps a check path to its target row ID (e.g. `laws/L08-no-splices/wire` -> `L8/wire`). */
export function targetOf(check: string): string | undefined {
  const m = /^laws\/(L)0*(\d+)-[a-z0-9-]+(\/[a-z][a-z-]*)?$/.exec(check) ?? /^semantics\/(S)0*(\d+)(\/[a-z][a-z-]*)?$/.exec(check);
  return m ? `${m[1]}${m[2]}${m[3] ?? ""}` : undefined;
}

/**
 * Parses `**Last milestone closed: <milestone|none>.**` from LAWS.md.
 * LAWS.md is protected by the spec lock, so changing this line requires a decision record.
 * Missing, duplicate, or invalid values are reported as errors.
 */
export function closedIn(text: string): { closed?: Closed; problems: string[] } {
  const found = [...text.matchAll(/^\*\*Last milestone closed:\s*(.*?)\.?\*\*\s*$/gm)].map((m) => m[1]!);
  const how = `LAWS.md must contain exactly one standalone line: \`**Last milestone closed: none.**\` (or one of ${MILESTONES.join(", ")})`;
  if (found.length !== 1) return { problems: [`"Last milestone closed" found ${found.length} times. ${how}`] };
  const word = found[0]!;
  if (word !== "none" && !isMilestone(word)) return { problems: [`invalid "Last milestone closed" value \`${word}\`. ${how}`] };
  return { closed: word, problems: [] };
}

/** Parses the law and rule tables and closed-milestone header from LAWS.md. */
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
    // Law rows: id | for all | it holds | evidence | check | due.
    // Rule rows: id | rule | evidence | check | due.
    const width = kind === "law" ? 6 : 5;
    if (cells.length !== width) {
      problems.push(`${id}: expected ${width} cells, found ${cells.length}`);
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
    if (evidence.length !== words.length) problems.push(`${id}: unknown evidence \`${written}\` (expected ${EVIDENCE.join(", ")})`);
    if (evidence.length && evidence.every((level) => level === "review")) problems.push(`${id}: cannot rely on review alone`);
    if (!target) problems.push(`${id}: invalid check \`${check}\` (expected laws/L<nn>-<name> or semantics/S<nn>, optionally with /<part>)`);
    if (target && kind === "law" && target.split("/")[0] !== law) problems.push(`${id}: check \`${check}\` targets ${target} instead of ${law}`);
    else if (target && (target.split("/")[1] ?? "") !== part) problems.push(`${id}: check \`${check}\` has ${target.includes("/") ? `part \`${target.split("/")[1]}\`` : "no part"}, which does not match row ${part ? `part \`${part}\`` : "(not a split row)"}`);
    if (!milestones.length || milestones.length !== named.length) problems.push(`${id}: due \`${dueText}\` must name a valid milestone (${MILESTONES.join(", ")})`);
    else if (milestones.length > 1) problems.push(`${id}: due \`${dueText}\` names ${milestones.length} milestones; split later parts into separate \`${law}/<part>\` rows`);
    if (laws.some((other) => other.id === id)) problems.push(`${id}: duplicate row`);
    if (!evidence.length || !target || milestones.length !== 1 || named.length !== 1) continue;
    const due = milestones[0]!;
    const whole = laws.find((other) => other.id === law);
    if (part && !whole) problems.push(`${id}: split row must follow a base ${law} row`);
    if (part && whole && whole.statement !== statement) problems.push(`${id}: split row must repeat the statement of ${law} verbatim`);
    if (part && whole && place(due) <= place(whole.due)) problems.push(`${id}: split row is due at ${due}, which must be later than ${law} (${whole.due})`);
    laws.push({ id, law, part, kind, evidence, check, target, due, dueText, statement });
  }
  for (const law of laws) if (!laws.some((other) => other.id === law.target)) problems.push(`${law.id}: check targets ${law.target}, which has no row in LAWS.md`);
  if (!laws.length) problems.push("LAWS.md contains no law or rule rows");
  return { laws, ...(record.closed ? { closed: record.closed } : {}), problems };
}

/** Extracts declared row IDs and evidence level from a test name prefix. */
export function declared(name: string): { ids: string[]; evidence: Evidence } | { problem: string } | undefined {
  const label = LABEL.exec(name);
  // Reject malformed law-like prefixes rather than silently ignoring them.
  if (!label) return /^[LS]\d+[\w/]/.test(name) ? { problem: `"${name}" looks like a law/rule prefix but is malformed; use \`L8 [fixture]: ...\` or \`L8/wire [fixture]: ...\`` } : undefined;
  const [, ids, evidence] = label;
  if (evidence === undefined) return { problem: `"${name}" names ${ids} without an evidence level; use \`${ids} [fixture]: ...\` or \`${ids} [property]: ...\`` };
  if (!isEvidence(evidence)) return { problem: `"${name}" declares unknown evidence \`${evidence}\` (expected ${EVIDENCE.join(", ")})` };
  return { ids: ids!.split(", "), evidence };
}

/** Parses node:test spec reporter output into a map of test name -> passed. Skipped/todo tests are omitted. */
export function parseRun(output: string): Map<string, boolean> {
  const ran = new Map<string, boolean>();
  for (const line of output.replace(/\u001b\[[0-9;]*m/g, "").split("\n")) {
    const m = /^\s*(✔|✖) (.+) \(\d+(?:\.\d+)?ms\)(.*)$/.exec(line);
    if (!m || /#\s*(SKIP|TODO)/i.test(m[3]!)) continue;
    ran.set(m[2]!, m[1] === "✔" && ran.get(m[2]!) !== false);
  }
  return ran;
}

/** Evaluates each LAWS.md row against the tests that ran. */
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
    // Match exact target ID only: tests for L8 do not satisfy L8/wire.
    const found = strongestFirst(passed.get(law.target) ?? []);
    // Match each required evidence level with a distinct passing test at that level or stronger.
    const wanted = strongestFirst(law.evidence);
    const checked = wanted.every((level, i) => found[i] !== undefined && rank(found[i]) >= rank(level));
    const dueNow = place(law.due) <= place(closed);
    const broken = failed.get(law.target) ?? 0;
    const have = found.length ? [...new Set(found)].map((level) => `${level} ×${found.filter((f) => f === level).length}`).join(", ") : "";
    const detail = checked
      ? have
      : (found.length ? `found ${have} (requires ${law.evidence.join(", ")})` : `no passing test covers ${law.target}`) + (broken ? `; ${broken} failed` : "");
    return { ...law, checked, found, dueNow, detail };
  });
  return { verdicts, problems };
}

/** Formats one summary line per law verdict. */
export function lines(verdicts: readonly Verdict[]): string[] {
  const width = (pick: (v: Verdict) => string): number => Math.max(...verdicts.map((v) => pick(v).length));
  const [id, evidence, check, due] = [width((v) => v.id), width((v) => v.evidence.join(", ")), width((v) => v.check), width((v) => v.due)];
  return verdicts.map((v) =>
    [(v.checked ? "checked" : v.dueNow ? "MISSING" : "pending").padEnd(7), v.id.padEnd(id), v.evidence.join(", ").padEnd(evidence), v.check.padEnd(check), `due ${v.due.padEnd(due)}`, v.detail].join("  "),
  );
}

export interface Suite {
  readonly ok: boolean;
  /** Single-line summary. */
  readonly note: string;
  /** Full table followed by any failures. */
  readonly report: string;
  readonly verdicts: readonly Verdict[];
}

export interface Asked {
  /** Override milestone to audit against instead of LAWS.md's closed milestone. */
  readonly at?: Milestone;
  /** Pinned law IDs from tools/laws-checked.txt; omitted skips pin comparison. */
  readonly pinned?: readonly string[];
}

/** Audits LAWS.md against node:test output. */
export function suite(lawsText: string, testOutput: string, asked: Asked = {}): Suite {
  const parsed = parseLaws(lawsText);
  const ran = parseRun(testOutput);
  const closed = asked.at ?? parsed.closed ?? "none";
  const { verdicts, problems: claims } = audit(parsed.laws, ran, closed);
  const problems = [...parsed.problems, ...claims];
  if (!ran.size) problems.push("no tests ran; cannot verify any laws");
  const due = verdicts.filter((v) => v.dueNow);
  const missing = due.filter((v) => !v.checked);
  for (const v of missing) problems.push(`${v.id} is due at ${v.due} but does not pass at required evidence (${v.evidence.join(", ")}): ${v.detail}`);
  if (asked.pinned) {
    // Spec §14: fail CI if any previously checked law regresses, regardless of due milestone.
    for (const id of asked.pinned) {
      const v = verdicts.find((row) => row.id === id);
      if (!v) problems.push(`${id} is pinned in ${PIN} but has no row in LAWS.md`);
      else if (!v.checked) problems.push(`${id} regressed: pinned in ${PIN} but no longer passes at required evidence (${v.evidence.join(", ")}): ${v.detail}`);
    }
    const unpinned = verdicts.filter((v) => v.checked && !asked.pinned!.includes(v.id)).map((v) => v.id);
    if (unpinned.length) problems.push(`${unpinned.join(", ")} ${unpinned.length > 1 ? "pass but are" : "passes but is"} not pinned in ${PIN} (run \`npm run laws -- --pin\`)`);
  }
  const when = asked.at ? `target milestone: ${asked.at}` : `last closed milestone: ${parsed.closed ?? "unreadable"}`;
  const note = `${verdicts.filter((v) => v.checked).length}/${verdicts.length} laws checked; ${when} (${due.length} due, ${missing.length} missing)`;
  return { ok: problems.length === 0, note, report: [...lines(verdicts), ...(problems.length ? ["", ...problems] : [])].join("\n"), verdicts };
}

const root = new URL("../", import.meta.url);
export const readLaws = (): string => readFileSync(new URL("LAWS.md", root), "utf8");

/** File pinning all currently passing law IDs (one per line). */
export const PIN = "tools/laws-checked.txt";
export const parsePinned = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
export const readPinned = (): string[] => parsePinned(readFileSync(new URL(PIN, root), "utf8"));
export const renderPinned = (verdicts: readonly Verdict[]): string =>
  [
    "# Laws and rules from LAWS.md currently passing at their required evidence level.",
    "# CI fails if any pinned ID regresses or a newly passing ID is not pinned (decisions/0024).",
    "# Generated by `npm run laws -- --pin`. Explain any removed IDs in your PR description.",
    ...verdicts.filter((v) => v.checked).map((v) => v.id),
    "",
  ].join("\n");

/** Runs the full test suite in a child process and returns spec reporter output. */
export function runTests(): string {
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "test/*.test.ts"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  return `${result.stdout}${result.stderr}`;
}

if (import.meta.main) {
  const at = process.argv.includes("--at") ? process.argv[process.argv.indexOf("--at") + 1] : undefined;
  if (process.argv.includes("--at") && (!at || !isMilestone(at))) throw new Error(`--at must be one of: ${MILESTONES.join(", ")}`);
  if (process.argv.includes("--pin")) {
    const was = readPinned();
    const { verdicts } = suite(readLaws(), runTests());
    const now = verdicts.filter((v) => v.checked).map((v) => v.id);
    writeFileSync(new URL(PIN, root), renderPinned(verdicts));
    const [added, removed] = [now.filter((id) => !was.includes(id)), was.filter((id) => !now.includes(id))];
    console.log(`${PIN}: ${now.length} laws checked (added: ${added.join(", ") || "none"}; removed: ${removed.join(", ") || "none"}). Review the diff before committing.`);
    process.exit(0);
  }
  const result = suite(readLaws(), runTests(), { ...(at && isMilestone(at) ? { at } : {}), pinned: readPinned() });
  console.log(`${result.report}\n\nlaws: ${result.note}`);
  process.exit(result.ok ? 0 : 1);
}
