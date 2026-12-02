// Gate G2: the spec, the contracts and the type tests must agree with each other.
// Every section, law, rule, question and code one of them names has to exist, and
// an identifier the spec names in backticks has to exist in the contracts, unless
// spec/xref-allow.txt says it is the server's name and not ours. The normative
// data files under spec/data/ have to agree with the tables they mirror.
//
// usage: node tools/xref.ts [--list]

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { dataProblems } from "./data.ts";

const defaultRoot = new URL("../", import.meta.url);
const toDirUrl = (dir: string | URL): URL =>
  dir instanceof URL ? (dir.href.endsWith("/") ? dir : new URL(`${dir.href}/`)) : pathToFileURL(dir.endsWith("/") ? dir : `${dir}/`);

export interface XrefCounts {
  readonly laws: number;
  readonly rules: number;
  readonly questions: number;
  readonly codes: number;
  readonly headings: number;
}

export interface XrefResult {
  readonly problems: readonly string[];
  readonly counts: XrefCounts;
}

/** Run every cross-reference check against `rootDir` (defaults to this repository root). */
export function runXref(rootDir: string | URL = defaultRoot): XrefResult {
  const base = toDirUrl(rootDir);
  const read = (path: string): string => readFileSync(new URL(path, base), "utf8");
  const spec = read("spec/spec.md");
  const contracts = read("spec/contracts.ts");
  const tests = read("spec/contracts.test-d.ts");
  const laws = read("LAWS.md");
  const allowed = new Set(read("spec/xref-allow.txt").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));

  const problems: string[] = [];
  const all = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map((m) => m[1] ?? m[0]);
  const sources: [string, string][] = [["spec", spec], ["contracts", contracts], ["tests", tests], ["LAWS.md", laws]];

  // 1. Section references.
  const headings = new Set(all(spec, /^#{2,3}\s+(\d+(?:\.\d+)?)[. ]/gm));
  for (const [name, text] of sources) {
    for (const ref of new Set(all(text, /§(\d+(?:\.\d+)?)/g))) {
      if (!headings.has(ref)) problems.push(`${name}: §${ref} is not a heading of the spec`);
    }
  }

  // 2. Laws, rules and open questions.
  const lawIds = new Set(all(spec, /^\| (L\d+) \|/gm));
  const ruleIds = new Set(all(spec, /^\| (S\d+) \|/gm));
  const openIds = new Set([...all(spec, /^\| (O-\d+) \|/gm), ...all(spec, /^- \*(O-\d+),/gm)]);
  for (const [name, text] of sources) {
    for (const id of new Set(all(text, /(?<![\w/])(L\d{1,2})\b(?!-)/g))) if (!lawIds.has(id)) problems.push(`${name}: ${id} is not a law`);
    for (const id of new Set(all(text, /(?<![\w/])(S\d{1,2})\b(?!-)/g))) if (!ruleIds.has(id)) problems.push(`${name}: ${id} is not a rule`);
    for (const id of new Set(all(text, /\b(O-\d+)\b/g))) if (!openIds.has(id)) problems.push(`${name}: ${id} is not a question`);
  }
  for (const id of [...lawIds, ...ruleIds]) {
    if (!new RegExp(`^\\| ${id} \\|`, "m").test(laws)) problems.push(`LAWS.md: no row for ${id}`);
  }

  // 3. Error and advisory codes.
  const union = (name: string): Set<string> => new Set(all(new RegExp(`export type ${name} =([\\s\\S]*?);\\n`).exec(contracts)?.[1] ?? "", /"([EA]-[A-Z-]+)"/g));
  const codes = new Set([...union("ErrorCode"), ...union("AdvisoryCode")]);
  for (const [name, text] of sources) {
    for (const code of new Set(all(text, /\b([EA]-[A-Z][A-Z-]*[A-Z])\b/g))) if (!codes.has(code)) problems.push(`${name}: ${code} is not a code in the contracts`);
  }
  for (const code of codes) if (!spec.includes(code)) problems.push(`contracts: ${code} is never explained in the spec`);

  // 4. Identifiers the spec names that the contracts lack.
  const words = new Set(all(contracts, /[A-Za-z_][A-Za-z0-9_]*/g));
  const unknown = new Map<string, number>();
  for (const m of spec.matchAll(/`([^`\n]+)`/g)) {
    for (const token of all(m[1]!, /[A-Za-z_][A-Za-z0-9_]*/g)) {
      const shaped = /[a-z][A-Z]/.test(token) || /^[A-Z][a-z]+[A-Z]/.test(token) || token.includes("_");
      if (token.length >= 4 && shaped && !words.has(token) && !allowed.has(token)) {
        unknown.set(token, spec.slice(0, m.index).split("\n").length);
      }
    }
  }
  for (const [token, line] of unknown) problems.push(`spec:${line}: \`${token}\` is not in the contracts (add it, fix the spec, or list it in spec/xref-allow.txt)`);

  // 5. The normative data files and the tables they mirror (spec §14).
  problems.push(...dataProblems(base));

  return {
    problems,
    counts: { laws: lawIds.size, rules: ruleIds.size, questions: openIds.size, codes: codes.size, headings: headings.size },
  };
}

/** Every cross-reference problem in `rootDir` (defaults to this repository root). */
export function xrefProblems(rootDir?: string | URL): string[] {
  return [...runXref(rootDir).problems];
}

if (import.meta.main) {
  const { problems, counts } = runXref();
  if (process.argv.includes("--list")) {
    console.log(`laws ${counts.laws}, rules ${counts.rules}, questions ${counts.questions}, codes ${counts.codes}, headings ${counts.headings}`);
  }
  if (problems.length) {
    console.error(problems.join("\n"));
    console.error(`\nxref: ${problems.length} problem(s)`);
    process.exit(1);
  }
  console.log(`xref: spec, contracts, tests and laws agree (${counts.laws} laws, ${counts.rules} rules, ${counts.questions} questions, ${counts.codes} codes)`);
}
