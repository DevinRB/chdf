// Gate G2: the spec, the contracts and the type tests must agree with each other.
// Every section, law, rule, question and code one of them names has to exist, and
// an identifier the spec names in backticks has to exist in the contracts, unless
// spec/xref-allow.txt says it is the server's name and not ours. The normative
// data files under spec/data/ have to agree with the tables they mirror.
//
// usage: node tools/xref.ts [--list]

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "ts-floor";
import { dataProblems } from "./data.ts";
import { EVIDENCE, parseLaws } from "./laws.ts";

const defaultRoot = new URL("../", import.meta.url);
const toDirUrl = (dir: string | URL): URL =>
  dir instanceof URL ? (dir.href.endsWith("/") ? dir : new URL(`${dir.href}/`)) : pathToFileURL(dir.endsWith("/") ? dir : `${dir}/`);

const DOC_FILES = [
  "README.md",
  "CHANGELOG.md",
  "AGENTS.md",
  "BUDGETS.md",
  "CONTRIBUTING.md",
  "CODE_OF_CONDUCT.md",
  "GOVERNANCE.md",
  "SECURITY.md",
  "editors/vscode/README.md",
  "editors/vscode/CHANGELOG.md",
  "demo/README.md",
  "dogfood/README.md",
  "fixtures/README.md",
] as const;

function walkFiles(dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs, ext));
    else if (entry.isFile() && entry.name.endsWith(ext)) out.push(abs);
  }
  return out;
}

function renderNotYetArg(expr: ts.Expression, sf: ts.SourceFile): string {
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isTemplateExpression(expr)) {
    let text = expr.head.text;
    for (const span of expr.templateSpans) {
      const inner = sf.text.slice(span.expression.getStart(sf), span.expression.getEnd()).replace(/\s+/g, " ").trim();
      text += `\${${inner}}${span.literal.text}`;
    }
    return text;
  }
  return sf.text.slice(expr.getStart(sf), expr.getEnd()).replace(/\s+/g, " ").trim();
}

function stripMarkdownCode(md: string): string {
  const withoutFences = md.replace(/^( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1\2[^\n]*$|$)/gm, (m) => m.replace(/[^\n]/g, " "));
  let out = "";
  for (let i = 0; i < withoutFences.length;) {
    if (withoutFences[i] !== "`") {
      out += withoutFences[i++];
      continue;
    }
    let ticks = 0;
    while (withoutFences[i + ticks] === "`") ticks++;
    const fence = "`".repeat(ticks);
    let end = withoutFences.indexOf(fence, i + ticks);
    while (end !== -1) {
      let len = 0;
      while (withoutFences[end + len] === "`") len++;
      if (len === ticks) break;
      end = withoutFences.indexOf(fence, end + len);
    }
    if (end === -1) {
      out += fence;
      i += ticks;
    } else {
      out += withoutFences.slice(i, end + ticks).replace(/[^\n]/g, " ");
      i = end + ticks;
    }
  }
  return out.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));
}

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
  const baseDir = fileURLToPath(base);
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

  // 6. Contract member count claims in README.md, AGENTS.md, and BUDGETS.md vs dogfood/golden/surface.txt.
  const surfaceCount = read("dogfood/golden/surface.txt").split("\n").map((l) => l.trim()).filter(Boolean).length;
  for (const doc of ["README.md", "AGENTS.md", "BUDGETS.md"]) {
    const text = read(doc);
    const lineAt = (idx: number): number => text.slice(0, idx).split("\n").length;
    for (const m of text.matchAll(/`?(\d+)\s*\/\s*(\d+)`?\s+(?:v[\d.]+\s+)?contract members\b/gi)) {
      const built = Number(m[1]);
      const total = Number(m[2]);
      if (built !== surfaceCount || total !== surfaceCount) {
        problems.push(`${doc}:${lineAt(m.index)}: contract member count is ${m[1]} / ${m[2]}, and dogfood/golden/surface.txt has ${surfaceCount}`);
      }
    }
    for (const m of text.matchAll(/\bAll\s+`?(\d+)`?\s+(?:specified\s+)?contract members\b/gi)) {
      if (Number(m[1]) !== surfaceCount) {
        problems.push(`${doc}:${lineAt(m.index)}: says "All ${m[1]} contract members", and dogfood/golden/surface.txt has ${surfaceCount}`);
      }
    }
  }

  // 7. Known Limitations (notYet() calls in src/ vs docs/limitations.md).
  const srcSites = new Map<string, number[]>();
  for (const abs of walkFiles(resolve(baseDir, "src"), ".ts")) {
    const rel = relative(baseDir, abs).replaceAll("\\", "/");
    const content = readFileSync(abs, "utf8");
    if (!content.includes("notYet")) continue;
    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "notYet") {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const arg0 = node.arguments[0];
        const tag = `${rel} :: ${arg0 ? renderNotYetArg(arg0, sf) : ""}`;
        const lines = srcSites.get(tag) ?? [];
        lines.push(line);
        srcSites.set(tag, lines);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  const unescapeHtml = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const limitations = read("docs/limitations.md");
  const docTags = new Set<string>();
  for (const m of limitations.matchAll(/<code>(src\/[^<\n]+ :: [^<\n]+)<\/code>/g)) {
    const tag = unescapeHtml(m[1]!);
    if (docTags.has(tag)) problems.push(`docs/limitations.md: duplicate notYet() site "${tag}"`);
    docTags.add(tag);
  }
  for (const [tag, lines] of srcSites) {
    if (!docTags.has(tag)) problems.push(`docs/limitations.md: missing notYet() site "${tag}" (${lines.map((l) => `:${l}`).join(", ")})`);
  }
  for (const tag of docTags) {
    if (!srcSites.has(tag)) problems.push(`docs/limitations.md: stale notYet() site "${tag}" (no longer in src/)`);
  }

  // 8. Relative markdown links across documentation files.
  const docsDir = resolve(baseDir, "docs");
  const examplesDir = resolve(baseDir, "examples");
  const exampleReadmes: string[] = [];
  if (existsSync(resolve(examplesDir, "README.md"))) {
    exampleReadmes.push("examples/README.md");
  }
  if (existsSync(examplesDir)) {
    for (const entry of readdirSync(examplesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory() && existsSync(resolve(examplesDir, entry.name, "README.md"))) {
        exampleReadmes.push(`examples/${entry.name}/README.md`);
      }
    }
  }
  const docPaths = [
    ...DOC_FILES,
    ...readdirSync(docsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".md"))
      .map((e) => `docs/${e.name}`)
      .sort(),
    ...exampleReadmes,
  ];
  for (const relDoc of docPaths) {
    const absDoc = resolve(baseDir, relDoc);
    const stripped = stripMarkdownCode(readFileSync(absDoc, "utf8"));
    const checkTarget = (raw: string, index: number): void => {
      if (/^(?:https?:|mailto:|data:|#)/i.test(raw)) return;
      const clean = raw.replace(/#.*$/, "").replace(/^<|>$/g, "");
      if (!clean) return;
      const resolved = resolve(dirname(absDoc), clean);
      if (!existsSync(resolved)) {
        const line = stripped.slice(0, index).split("\n").length;
        const relTarget = relative(baseDir, resolved).replaceAll("\\", "/");
        problems.push(`${relDoc}:${line}: broken markdown link "${raw}" (missing "${relTarget}")`);
      }
    };
    for (const m of stripped.matchAll(/\[(?:[^\[\]\n]|\[[^\[\]\n]*\])*\]\(([^)\s]+)(?:\s+"[^"\n]*")?\)/g)) {
      checkTarget(m[1]!, m.index);
    }
    for (const m of stripped.matchAll(/^\[[^\]\n]+\]:\s*(\S+)/gm)) {
      checkTarget(m[1]!, m.index);
    }
  }

  // 9. Static test() law/rule labels and evidence tags across test/*.test.ts (runs in <1s vs waiting for full test suite).
  const testDir = resolve(baseDir, "test");
  if (existsSync(testDir)) {
    const parsedLaws = parseLaws(laws);
    const validLawIds = new Set(parsedLaws.laws.map((l) => l.id));
    const validEvidence = new Set<string>(EVIDENCE);
    const idPat = "[LS]\\d+(?:/[a-z][a-z-]*)?";
    const labelPat = new RegExp(`^(${idPat}(?:, ${idPat})*)(?![\\w/])(?: \\[([^\\]]*)\\])?`);
    for (const entry of readdirSync(testDir).filter((n) => n.endsWith(".test.ts")).sort()) {
      const absTest = resolve(testDir, entry);
      const sf = ts.createSourceFile(absTest, readFileSync(absTest, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "test" &&
          node.arguments.length >= 1 &&
          ts.isStringLiteral(node.arguments[0]!)
        ) {
          const title = node.arguments[0]!.text;
          const m = labelPat.exec(title);
          if (m) {
            const line = sf.getLineAndCharacterOfPosition(node.arguments[0]!.getStart(sf)).line + 1;
            const ids = m[1]!.split(", ");
            for (const id of ids) {
              if (!validLawIds.has(id)) {
                problems.push(`test/${entry}:${line}: test "${title}" references unknown law/rule ID \`${id}\``);
              }
            }
            if (m[2] !== undefined) {
              for (const ev of m[2].split(",").map((s) => s.trim())) {
                if (!validEvidence.has(ev)) {
                  problems.push(`test/${entry}:${line}: test "${title}" declares unknown evidence \`${ev}\` (expected ${EVIDENCE.join(", ")})`);
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  }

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
