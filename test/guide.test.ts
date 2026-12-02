// The guide (spec §3.2, §14): the whole DSL in one reading, generated from the
// files under spec/data/ so that it cannot drift from them. It is the entry
// point `chdf/guide`, and the core entry point carries none of it (decision
// 0022). The edits here are made on copies, never on the files.

import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import * as entry from "../src/guide.ts";
import { guide } from "../src/guide.ts";
import * as core from "../src/index.ts";
import { type FunctionsFile, type RulesFile, type TypesFile, type VerbsFile, type ErrorsFile, rulesProblems, rulesTable } from "../tools/data.ts";
import { guideSize } from "../tools/guide.ts";
import { parseLaws } from "../tools/laws.ts";

const root = new URL("../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");
const file = <T>(name: string): T => JSON.parse(read(`spec/data/${name}`)) as T;
const lawsText = read("LAWS.md");
const text = guide();
const lines = text.split("\n");
/** The lines under one heading. */
const under = (heading: string): string[] => {
  const rest = lines.slice(lines.indexOf(`## ${heading}`) + 1);
  return rest.slice(0, rest.findIndex((line) => line.startsWith("## ")) >>> 0);
};

/**
 * What was measured, for open question O-19. The text is as issue #37 measured
 * it (decisions/0012-guide-size.md). Issue #82 moved the guide to an entry
 * point of its own (decisions/0022-guide-entry-point.md), so what was "the
 * guide's cost in the core" is now two numbers: the entry point `chdf/guide`,
 * and what importing it adds to a bundle that already has `chdf`.
 * The guide grows with the DSL; past the tolerance, measure again
 * (`npm run guide -- --size`), move these, and say so in the pull request.
 * Issue #114 added functions.json and the section that renders it, and
 * re-measured (decisions/0037). Issue #29 restated the rows of §8.1 so that
 * each says what its verb does on its own, and re-measured (decisions/0047).
 * Issue #83 added signatures.json (version, built surface, call signatures and
 * a canonical runnable example) and re-measured (decisions/0091).
 */
const MEASURED = { chars: 30_608, gzip: 11_046, entry: 13_952, besideCore: 13_691 };
const TOLERANCE = 0.1;

test("§3.2: guide() names every verb of verbs.json, with its schema, order and role effect", () => {
  const { verbs, propagation } = file<VerbsFile>("verbs.json");
  assert.equal(verbs.length, 23);
  const section = under("Verbs");
  for (const verb of verbs) {
    const line = section.find((l) => l.startsWith(`${verb.name}: `));
    assert.ok(line, `no line for the verb ${verb.name}`);
    assert.ok(line.includes(verb.schema) && line.includes(`order ${verb.order}`) && line.includes(verb.notes), line);
  }
  const roles = under("Roles");
  for (const row of [...verbs, ...propagation]) {
    const line = roles.find((l) => l.slice(0, l.indexOf(": ")).split(", ").includes(row.name));
    assert.ok(line, `no role effect for ${row.name}`);
    assert.ok(line.includes(row.clocks) && line.includes(row.measures), line);
  }
});

test("§3.2: guide() names every built-in of functions.json, once for each receiver's signature, with what it takes and what it gives (decisions/0037)", () => {
  const { functions } = file<FunctionsFile>("functions.json");
  assert.equal(Object.keys(functions).length, 25);
  const section = under("Built-ins");
  const signatures = Object.values(functions).flat();
  assert.equal(section.filter((line) => line && !line.startsWith("name(")).length, signatures.length);
  for (const [name, rows] of Object.entries(functions)) {
    for (const row of rows) {
      const line = section.find((l) => l.startsWith(`${name}(`) && l.includes(` on ${row.receivers.join(" ")}: ${row.result}`));
      assert.ok(line, `no line for the built-in ${name} on ${row.receivers.join(" ")}`);
      for (const p of [...row.args, ...row.options]) assert.ok(line.includes(`${p.name}${p.optional ? "?" : ""}: ${p.type}`), `${name}: ${p.name} is not on its line`);
    }
  }
  // Each line says one receiver's truth: a Date has no time of day and no zone (6c), and is moved to a Date (6d).
  assert.ok(section.includes("dt.year() on date: TInt<16, false>"));
  assert.ok(section.includes("dt.year({ tz?: string }) on time: TInt<16, false>"));
  assert.ok(section.includes("dt.hour({ tz?: string }) on time: TInt<8, false>"));
  assert.ok(!section.some((line) => /^dt\.(hour|minute|second)\(.* on .*date/.test(line)));
  assert.ok(section.includes("plus(length: DurationInput) on date: TDate"));
  assert.ok(section.includes("plus(length: DurationInput) on time: TTime"));
});

test("§3.2: guide() names every law and rule of LAWS.md, as LAWS.md states it", () => {
  const parsed = parseLaws(lawsText);
  assert.deepEqual(parsed.problems, []);
  // A law that falls due in two parts has a second row (`L8/wire`), which repeats the statement and is not a law of its own.
  const own = parsed.laws.filter((law) => !law.part);
  assert.equal(own.length, 15 + 27);
  const rules = file<RulesFile>("rules.json");
  // The ids the law suite reads are the ids the data file carries, in order.
  assert.deepEqual([...rules.laws, ...rules.rules].map((row) => row.id), own.map((law) => law.id));
  for (const law of rules.laws) {
    const line = under("Laws").find((l) => l.startsWith(`${law.id}. `));
    assert.ok(line?.includes(law.forAll) && line.includes(law.holds), `${law.id}: ${line}`);
    assert.ok(lawsText.includes(`| ${law.id} | ${law.forAll} | ${law.holds} |`), `${law.id} is not LAWS.md's text`);
  }
  for (const rule of rules.rules) {
    assert.ok(under("Rules").includes(`${rule.id}. ${rule.rule}`), `no line for ${rule.id}`);
    assert.ok(lawsText.includes(`| ${rule.id} | ${rule.rule} |`), `${rule.id} is not LAWS.md's text`);
  }
});

test("§3.2: guide() names every code of errors.json, with when it is raised and its fix", () => {
  const { codes } = file<ErrorsFile>("errors.json");
  assert.equal(Object.keys(codes).length, 35);
  for (const [code, entry] of Object.entries(codes)) {
    const line = under("Codes").find((l) => l.startsWith(`${code}. `));
    assert.ok(line?.includes(entry.when) && line.endsWith(` Fix: ${entry.fix}`), `${code}: ${line}`);
  }
});

test("§3.2: guide() names every type of types.json and every operator of each, per row and as a reduction", () => {
  const types = file<TypesFile>("types.json");
  const section = under("Expressions");
  assert.ok(section.includes(`Types: ${types.types.join(" ")}.`));
  const split = section.indexOf("On a reduction:");
  for (const [part, table] of [[section.slice(0, split), types.operators.row], [section.slice(split), types.operators.agg]] as const) {
    const offered = (type: string): string[] =>
      part.filter((l) => l.startsWith("every type: ") || l.slice(0, l.indexOf(": ")).split(", ").includes(type)).flatMap((l) => l.slice(l.indexOf(": ") + 2).split(" ")).filter((name) => name !== "nothing" && name !== "more");
    for (const [type, operators] of Object.entries(table)) assert.deepEqual(offered(type).sort(), [...operators].sort(), type);
  }
});

test("§14: rules.json is what LAWS.md generates, and a change to either side is a disagreement", () => {
  const rules = file<RulesFile>("rules.json");
  const generated = rulesTable(lawsText);
  assert.deepEqual(rulesProblems(rules, generated), []);
  const edited = { ...rules, rules: rules.rules.map((row) => (row.id === "S5" ? { ...row, rule: "NULL is never a group key." } : row)) };
  assert.match(rulesProblems(edited, generated).join("\n"), /rules\.json: S5 is .*NULL is never a group key.*and LAWS\.md gives .*NULL is a group key/);
  assert.match(rulesProblems({ ...rules, laws: rules.laws.slice(1) }, generated).join("\n"), /L1 is missing, and LAWS\.md gives/);
  // The other direction: LAWS.md moves and the file stays.
  assert.match(rulesProblems(rules, rulesTable(lawsText.replace("| L3 | plans `p` |", "| L3 | plans `q` |"))).join("\n"), /L3 is .*plans `p`.*and LAWS\.md gives .*plans `q`/);
  assert.match(rulesProblems(rules, rulesTable(`${lawsText}\n| S28 | A new rule. | fixture | \`semantics/S28\` | M2 |`)).join("\n"), /S28 is missing, and LAWS\.md gives/);
});

test("§14: guide() is generated from the data: a change to any data file is a change to the guide", async () => {
  // A copy of the module and of what it reads, inside the repository.
  // One directory per edit: a module graph is loaded once per URL, JSON included.
  const scratch = new URL(`.scratch/guide-${process.pid}/`, root);
  const generated = async (edit?: { name: string; from: string; to: string }): Promise<string> => {
    const copy = new URL(`${edit?.name ?? "as-is"}/`, scratch);
    mkdirSync(new URL("src/", copy), { recursive: true });
    cpSync(new URL("src/guide.ts", root), new URL("src/guide.ts", copy));
    cpSync(new URL("spec/data/", root), new URL("spec/data/", copy), { recursive: true });
    if (edit) {
      const path = new URL(`spec/data/${edit.name}`, copy);
      const was = readFileSync(path, "utf8");
      assert.ok(was.includes(edit.from), `${edit.name} no longer holds ${edit.from}`);
      writeFileSync(path, was.replace(edit.from, edit.to));
    }
    const module = (await import(new URL("src/guide.ts", copy).href)) as { guide(): string };
    return module.guide();
  };
  try {
    assert.equal(await generated(), text, "the copy says what the original says");
    const edits = [
      { name: "verbs.json", from: '"name": "distinct"', to: '"name": "unique"', gone: "distinct: same; order none.", there: "unique: same; order none." },
      { name: "errors.json", from: "Use one of the values the column's type lists.", to: "Pick a listed value.", gone: "Fix: Use one of the values the column's type lists.", there: "E-VALUE. A literal or a bound parameter outside a closed domain (S25). Fix: Pick a listed value." },
      { name: "rules.json", from: "NULL is a group key and forms a group", to: "NULL is a group key", gone: "S5. NULL is a group key and forms a group", there: "S5. NULL is a group key, unless" },
      { name: "types.json", from: '"uuid": ["as", ', to: '"uuid": ["as", "between", ', gone: "uuid, ip, opaque: nothing more", there: "uuid: between" },
      { name: "signatures.json", from: `"version": "${(JSON.parse(read("package.json")) as { version: string }).version}"`, to: '"version": "9.9.9"', gone: `chdf v${(JSON.parse(read("package.json")) as { version: string }).version}`, there: "chdf v9.9.9" },
    ];
    for (const edit of edits) {
      const changed = await generated(edit);
      assert.ok(text.includes(edit.gone) && !changed.includes(edit.gone), `${edit.name}: the guide still says "${edit.gone}"`);
      assert.ok(changed.includes(edit.there) && !text.includes(edit.there), `${edit.name}: the guide does not say "${edit.there}"`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("§3.2: guide() is a function of the data alone: the same text on every call, and no reference left open", () => {
  assert.equal(guide(), text);
  assert.ok(text.startsWith("# chdf guide\n") && text.endsWith("\n"));
  assert.ok(!/undefined|\[object|[:;] null\b/.test(text), "a missing cell was rendered");
  assert.ok(!/\$[^$\n]+\$/.test(text), "raw LaTeX leaked into guide()");
  // Every law, rule and code a line mentions is one the guide itself explains.
  for (const id of new Set(text.match(/(?<![\w/])[LS]\d{1,2}\b(?!-)/g))) assert.ok(lines.some((l) => l.startsWith(`${id}. `)), `${id} is mentioned and not explained`);
  for (const code of new Set(text.match(/\b[EA]-[A-Z][A-Z-]*[A-Z]\b/g))) assert.ok(lines.some((l) => l.startsWith(`${code}. `)), `${code} is mentioned and not explained`);
});

test("§3.2: guide() includes version, built surface, call signatures and a runnable example that compiles (#83)", () => {
  const pkg = JSON.parse(read("package.json")) as { version: string };
  assert.ok(text.includes(`chdf v${pkg.version}`), "guide() prints the installed version");
  assert.ok(text.includes("Built surface:"), "guide() states the built surface");
  assert.ok(text.includes("Call: join(") && text.includes("ewm(") && text.includes("widen()") && text.includes("inRange("), "guide() prints verb and operator signatures");
  assert.ok(text.includes("tableRef(") && text.includes("param.optional(") && text.includes("collect("), "guide() prints constructor and terminal signatures");
  // Extract the guide's own Quickstart example and compile it against live `chdf` exports.
  const match = /## Quickstart\n```ts\n([\s\S]*?)\n```/.exec(text);
  assert.ok(match?.[1], "guide() contains a Quickstart ts code fence");
  const code = match[1]!;
  const imported = /^import\s*\{([^}]+)\}\s*from\s*"chdf";\n/.exec(code);
  assert.ok(imported?.[1], "Quickstart imports from chdf");
  const names = imported[1]!.split(",").map((s) => s.trim()).filter(Boolean);
  const body = `${code.slice(imported[0].length)}\nreturn compiled;`;
  const run = new Function(...names, body) as (...args: unknown[]) => core.CompiledQuery;
  const compiled = run(...names.map((n) => (core as Record<string, unknown>)[n]));
  assert.match(compiled.sql, /SELECT .* FROM `analytics`\.`orders` .* WHERE .* GROUP BY .* ORDER BY .* DESC NULLS LAST LIMIT 10/);
  assert.ok(compiled.params.some((p) => p.name === "sym" && p.value === "AAPL"), "bound param sym=AAPL emitted");
  assert.deepEqual(compiled.unbound.map((p) => [p.name, p.required]), [["minPx", false]], "optional minPx stays unbound with required: false (S26)");
});

test("§3.2: guide is the one export of chdf/guide, and the core entry point does not have it", () => {
  const exports = (JSON.parse(read("package.json")) as { exports: Record<string, { types: string; import: string }> }).exports;
  assert.deepEqual(exports, {
    ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
    "./guide": { types: "./dist/guide.d.ts", import: "./dist/guide.js" },
    "./source": { types: "./dist/source.d.ts", import: "./dist/source.js" },
    "./arrow": { types: "./dist/arrow.d.ts", import: "./dist/arrow.js" },
    "./model": { types: "./dist/model.d.ts", import: "./dist/model.js" },
    "./sealed": { types: "./dist/sealed.d.ts", import: "./dist/sealed.js" },
    "./seal": { types: "./dist/seal.d.ts", import: "./dist/seal.js" },
    "./packs/ts": { types: "./dist/packs/ts.d.ts", import: "./dist/packs/ts.js" },
    "./packs/exact": { types: "./dist/packs/exact.d.ts", import: "./dist/packs/exact.js" },
    "./local": { types: "./dist/local.d.ts", import: "./dist/local.js" },
  });
  assert.deepEqual(Object.keys(entry), ["guide"]);
  assert.equal(typeof entry.guide, "function");
  assert.ok(!("guide" in core), "guide() is exported from chdf/guide, not from chdf (decision 0022)");
});

test("O-19: the guide's size is what was measured, within a tenth, and the core entry point pays none of it", async () => {
  const size = await guideSize();
  const near = (actual: number, measured: number, what: string): void =>
    assert.ok(Math.abs(actual - measured) <= measured * TOLERANCE, `${what} is ${actual}, and ${measured} was measured: measure again with \`npm run guide -- --size\``);
  near(size.chars, MEASURED.chars, "the guide's length in characters");
  near(size.gzip, MEASURED.gzip, "the guide's size in gzip bytes");
  near(size.entry, MEASURED.entry, "the entry point chdf/guide, in gzip bytes");
  near(size.both - size.core, MEASURED.besideCore, "what importing chdf/guide adds to a bundle that has chdf, in gzip bytes");
  assert.equal(size.tokens, Math.round(size.chars / 4));
  // What the guide costs the core is no longer a difference to estimate. It is
  // nothing, by the bundler's own account of what each bundle carries: the core
  // has the fixes and the established cells of reductions.json (decision 0041)
  // and no other data, and the six files the guide renders travel with the guide.
  assert.deepEqual(size.coreData, ["cells.json", "fixes.json"]);
  assert.deepEqual(size.entryData, ["errors.json", "functions.json", "rules.json", "signatures.json", "types.json", "verbs.json"]);
  // The two entry points share no bytes, so both together cost about their sum.
  assert.ok(size.both > size.core && size.both <= size.core + size.entry);
});
