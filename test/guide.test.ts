// Tests for `guide()` in `chdf/guide` (spec §3.2, §14; decision 0022):
// verifies generated DSL reference completeness, spec/data/ synchronization,
// entry-point isolation from core `chdf`, and bundle-size budgets.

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
/** Returns lines belonging to a single `## Heading` section. */
const under = (heading: string): string[] => {
  const rest = lines.slice(lines.indexOf(`## ${heading}`) + 1);
  return rest.slice(0, rest.findIndex((line) => line.startsWith("## ")) >>> 0);
};

/**
 * Measured guide size baselines for open question O-19 (decisions 0012, 0022, 0037, 0047, 0091).
 * Tracks both the standalone `chdf/guide` bundle and its incremental cost when imported alongside core `chdf`.
 * Re-measure with `npm run guide -- --size` when intentional DSL growth exceeds TOLERANCE.
 */
const MEASURED = { chars: 30_608, gzip: 11_046, entry: 13_952, besideCore: 13_691 };
const TOLERANCE = 0.1;

test("§3.2: guide() documents every verb in verbs.json with schema, order, and role effects", () => {
  const { verbs, propagation } = file<VerbsFile>("verbs.json");
  assert.equal(verbs.length, 23);
  const section = under("Verbs");
  for (const verb of verbs) {
    const line = section.find((l) => l.startsWith(`${verb.name}: `));
    assert.ok(line, `missing verb line for ${verb.name}`);
    assert.ok(line.includes(verb.schema) && line.includes(`order ${verb.order}`) && line.includes(verb.notes), line);
  }
  const roles = under("Roles");
  for (const row of [...verbs, ...propagation]) {
    const line = roles.find((l) => l.slice(0, l.indexOf(": ")).split(", ").includes(row.name));
    assert.ok(line, `missing role effect line for ${row.name}`);
    assert.ok(line.includes(row.clocks) && line.includes(row.measures), line);
  }
});

test("§3.2: guide() documents every built-in signature in functions.json by receiver type (decisions/0037)", () => {
  const { functions } = file<FunctionsFile>("functions.json");
  assert.equal(Object.keys(functions).length, 25);
  const section = under("Built-ins");
  const signatures = Object.values(functions).flat();
  assert.equal(section.filter((line) => line && !line.startsWith("name(")).length, signatures.length);
  for (const [name, rows] of Object.entries(functions)) {
    for (const row of rows) {
      const line = section.find((l) => l.startsWith(`${name}(`) && l.includes(` on ${row.receivers.join(" ")}: ${row.result}`));
      assert.ok(line, `missing built-in line for ${name} on ${row.receivers.join(" ")}`);
      for (const p of [...row.args, ...row.options]) assert.ok(line.includes(`${p.name}${p.optional ? "?" : ""}: ${p.type}`), `${name}: missing parameter ${p.name}`);
    }
  }
  // Verify date vs time receiver distinctions (decisions/0037 items 6c, 6d).
  assert.ok(section.includes("dt.year() on date: TInt<16, false>"));
  assert.ok(section.includes("dt.year({ tz?: string }) on time: TInt<16, false>"));
  assert.ok(section.includes("dt.hour({ tz?: string }) on time: TInt<8, false>"));
  assert.ok(!section.some((line) => /^dt\.(hour|minute|second)\(.* on .*date/.test(line)));
  assert.ok(section.includes("plus(length: DurationInput) on date: TDate"));
  assert.ok(section.includes("plus(length: DurationInput) on time: TTime"));
});

test("§3.2: guide() lists every law and semantic rule verbatim from LAWS.md", () => {
  const parsed = parseLaws(lawsText);
  assert.deepEqual(parsed.problems, []);
  // Split-milestone rows (e.g. `L8/wire`) repeat the base statement and are not distinct entries in rules.json.
  const own = parsed.laws.filter((law) => !law.part);
  assert.equal(own.length, 15 + 27);
  const rules = file<RulesFile>("rules.json");
  // Law and rule IDs in rules.json match LAWS.md in exact order.
  assert.deepEqual([...rules.laws, ...rules.rules].map((row) => row.id), own.map((law) => law.id));
  for (const law of rules.laws) {
    const line = under("Laws").find((l) => l.startsWith(`${law.id}. `));
    assert.ok(line?.includes(law.forAll) && line.includes(law.holds), `${law.id}: ${line}`);
    assert.ok(lawsText.includes(`| ${law.id} | ${law.forAll} | ${law.holds} |`), `${law.id} must match LAWS.md`);
  }
  for (const rule of rules.rules) {
    assert.ok(under("Rules").includes(`${rule.id}. ${rule.rule}`), `missing line for ${rule.id}`);
    assert.ok(lawsText.includes(`| ${rule.id} | ${rule.rule} |`), `${rule.id} must match LAWS.md`);
  }
});

test("§3.2: guide() documents every error and advisory code in errors.json with trigger and fix", () => {
  const { codes } = file<ErrorsFile>("errors.json");
  assert.equal(Object.keys(codes).length, 35);
  for (const [code, entry] of Object.entries(codes)) {
    const line = under("Codes").find((l) => l.startsWith(`${code}. `));
    assert.ok(line?.includes(entry.when) && line.endsWith(` Fix: ${entry.fix}`), `${code}: ${line}`);
  }
});

test("§3.2: guide() documents every type and its row/aggregation operators from types.json", () => {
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

test("§14: rules.json matches LAWS.md and detects drift in either direction", () => {
  const rules = file<RulesFile>("rules.json");
  const generated = rulesTable(lawsText);
  assert.deepEqual(rulesProblems(rules, generated), []);
  const edited = { ...rules, rules: rules.rules.map((row) => (row.id === "S5" ? { ...row, rule: "NULL is never a group key." } : row)) };
  assert.match(rulesProblems(edited, generated).join("\n"), /rules\.json: S5 is .*NULL is never a group key.*and LAWS\.md gives .*NULL is a group key/);
  assert.match(rulesProblems({ ...rules, laws: rules.laws.slice(1) }, generated).join("\n"), /L1 is missing, and LAWS\.md gives/);
  // Reverse direction: LAWS.md changes while rules.json stays unchanged.
  assert.match(rulesProblems(rules, rulesTable(lawsText.replace("| L3 | plans `p` |", "| L3 | plans `q` |"))).join("\n"), /L3 is .*plans `p`.*and LAWS\.md gives .*plans `q`/);
  assert.match(rulesProblems(rules, rulesTable(`${lawsText}\n| S28 | A new rule. | fixture | \`semantics/S28\` | M2 |`)).join("\n"), /S28 is missing, and LAWS\.md gives/);
});

test("§14: guide() dynamically reflects changes to every spec/data/ JSON file", async () => {
  // Copy src/guide.ts and spec/data/ into isolated temp dirs so each dynamic import gets a fresh module graph.
  const scratch = new URL(`.scratch/guide-${process.pid}/`, root);
  const generated = async (edit?: { name: string; from: string; to: string }): Promise<string> => {
    const copy = new URL(`${edit?.name ?? "as-is"}/`, scratch);
    mkdirSync(new URL("src/", copy), { recursive: true });
    cpSync(new URL("src/guide.ts", root), new URL("src/guide.ts", copy));
    cpSync(new URL("spec/data/", root), new URL("spec/data/", copy), { recursive: true });
    if (edit) {
      const path = new URL(`spec/data/${edit.name}`, copy);
      const was = readFileSync(path, "utf8");
      assert.ok(was.includes(edit.from), `${edit.name} no longer contains ${edit.from}`);
      writeFileSync(path, was.replace(edit.from, edit.to));
    }
    const module = (await import(new URL("src/guide.ts", copy).href)) as { guide(): string };
    return module.guide();
  };
  try {
    assert.equal(await generated(), text, "unmodified copy must match live guide()");
    const edits = [
      { name: "verbs.json", from: '"name": "distinct"', to: '"name": "unique"', gone: "distinct: same; order none.", there: "unique: same; order none." },
      { name: "errors.json", from: "Use one of the values allowed by the column's type.", to: "Pick a listed value.", gone: "Fix: Use one of the values allowed by the column's type.", there: "E-VALUE. A literal or bound parameter outside a closed domain (S25). Fix: Pick a listed value." },
      { name: "rules.json", from: "NULL is a group key and forms a group", to: "NULL is a group key", gone: "S5. NULL is a group key and forms a group", there: "S5. NULL is a group key, unless" },
      { name: "types.json", from: '"uuid": ["as", ', to: '"uuid": ["as", "between", ', gone: "uuid, ip, opaque: nothing more", there: "uuid: between" },
      { name: "signatures.json", from: `"version": "${(JSON.parse(read("package.json")) as { version: string }).version}"`, to: '"version": "9.9.9"', gone: `chdf v${(JSON.parse(read("package.json")) as { version: string }).version}`, there: "chdf v9.9.9" },
    ];
    for (const edit of edits) {
      const changed = await generated(edit);
      assert.ok(text.includes(edit.gone) && !changed.includes(edit.gone), `${edit.name}: edited guide still contains "${edit.gone}"`);
      assert.ok(changed.includes(edit.there) && !text.includes(edit.there), `${edit.name}: edited guide missing "${edit.there}"`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("§3.2: guide() is deterministic, well-formed, and explains every referenced law, rule, and code", () => {
  assert.equal(guide(), text);
  assert.ok(text.startsWith("# chdf guide\n") && text.endsWith("\n"));
  assert.ok(!/undefined|\[object|[:;] null\b/.test(text), "unexpected null/undefined artifact in guide()");
  assert.ok(!/\$[^$\n]+\$/.test(text), "raw LaTeX leaked into guide()");
  // Every mentioned law, rule, and error/advisory code must have a corresponding entry.
  for (const id of new Set(text.match(/(?<![\w/])[LS]\d{1,2}\b(?!-)/g))) assert.ok(lines.some((l) => l.startsWith(`${id}. `)), `${id} referenced without definition`);
  for (const code of new Set(text.match(/\b[EA]-[A-Z][A-Z-]*[A-Z]\b/g))) assert.ok(lines.some((l) => l.startsWith(`${code}. `)), `${code} referenced without definition`);
});

test("§3.2: guide() includes version, built surface, signatures, and a runnable Quickstart example (#83)", () => {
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

test("§3.2: guide() is exported only from chdf/guide and omitted from core chdf", () => {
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
  assert.ok(!("guide" in core), "guide() must only be exported from chdf/guide, not core chdf (decision 0022)");
});

test("O-19: guide() text and bundle sizes stay within 10% of measured baselines with zero core overhead", async () => {
  const size = await guideSize();
  const near = (actual: number, measured: number, what: string): void =>
    assert.ok(Math.abs(actual - measured) <= measured * TOLERANCE, `${what} is ${actual} (baseline ${measured}); re-measure with \`npm run guide -- --size\``);
  near(size.chars, MEASURED.chars, "guide character count");
  near(size.gzip, MEASURED.gzip, "guide gzip bytes");
  near(size.entry, MEASURED.entry, "chdf/guide gzip bytes");
  near(size.both - size.core, MEASURED.besideCore, "incremental gzip bytes of importing chdf/guide alongside chdf");
  assert.equal(size.tokens, Math.round(size.chars / 4));
  // Verify via esbuild metafile that core bundles only cells.json and fixes.json, while guide bundles the six spec/data files.
  assert.deepEqual(size.coreData, ["cells.json", "fixes.json"]);
  assert.deepEqual(size.entryData, ["errors.json", "functions.json", "rules.json", "signatures.json", "types.json", "verbs.json"]);
  // Core and guide bundles share virtually no code, so combined size is bounded by their sum.
  assert.ok(size.both > size.core && size.both <= size.core + size.entry);
});
