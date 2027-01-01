// Tests for `guide()` in `chdf/guide` (spec §3.2, §14; decision 0022):
// verifies generated DSL reference completeness, spec/data/ synchronization,
// entry-point isolation from core `chdf`, and bundle-size budgets.

import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { runCli } from "../src/cli.ts";
import { setPackDocs } from "../src/guide-registry.ts";
import * as entry from "../src/guide.ts";
import { functionDocs, guide, help, lookupDoc, searchDocs } from "../src/guide.ts";
import * as core from "../src/index.ts";
import { type DocsFile, type ErrorsFile, type FunctionsFile, type RulesFile, type SignaturesFile, type TypesFile, type VerbsFile, docsProblems, rulesProblems, rulesTable } from "../tools/data.ts";
import { guideSize } from "../tools/guide.ts";
import { parseLaws } from "../tools/laws.ts";

// Importing ../src/cli.ts above auto-registers optional pack docs; reset so standalone guide tests measure core chdf/guide.
setPackDocs(Object.freeze({}));

const root = new URL("../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");
const file = <T>(name: string): T => JSON.parse(read(`spec/data/${name}`)) as T;
const lawsText = read("LAWS.md");
const text = guide();
const lines = text.split("\n");
/** Returns lines belonging to a single `## Heading` section. */
const under = (heading: string): string[] => {
  const rest = lines.slice(lines.indexOf(`## ${heading}`) + 1);
  const next = rest.findIndex((line) => line.startsWith("## "));
  return next < 0 ? rest : rest.slice(0, next);
};

/**
 * Measured guide size baselines for open question O-19 (decisions 0012, 0022, 0037, 0047, 0091, 0100, 0192, 0193, 0225, 0226, 0244, 0245, 0258).
 * Tracks both the standalone `chdf/guide` bundle and its incremental cost when imported alongside core `chdf`.
 * Re-measure with `npm run guide -- --size` when intentional DSL growth exceeds TOLERANCE.
 */
const MEASURED = { chars: 152_645, gzip: 46_289, entry: 61_446, besideCore: 61_192 };
const TOLERANCE = 0.1;

test("§3.2: guide() documents every verb in verbs.json with schema, order, explanation, and role effects", () => {
  const { verbs, propagation } = file<VerbsFile>("verbs.json");
  const docsFile = file<DocsFile>("docs.json");
  assert.equal(verbs.length, 45);
  const section = under("Verbs");
  for (const verb of verbs) {
    const line = section.find((l) => l.startsWith(`${verb.name}: `));
    assert.ok(line, `missing verb line for ${verb.name}`);
    const summary = docsFile.verbs[verb.name]?.summary ?? "";
    assert.ok(summary.length > 0, `missing docs.json summary for verb ${verb.name}`);
    assert.ok(line.includes(verb.schema) && line.includes(`order ${verb.order}`) && line.includes(summary) && line.includes(verb.notes), line);
  }
  const roles = under("Roles");
  for (const row of [...verbs, ...propagation]) {
    const line = roles.find((l) => l.slice(0, l.indexOf(": ")).split(", ").includes(row.name));
    assert.ok(line, `missing role effect line for ${row.name}`);
    assert.ok(line.includes(row.clocks) && line.includes(row.measures), line);
  }
});

test("§3.2: guide() documents every built-in signature in functions.json by receiver type with explanation (decisions/0037, 0100)", () => {
  const { functions } = file<FunctionsFile>("functions.json");
  const docsFile = file<DocsFile>("docs.json");
  assert.equal(Object.keys(functions).length, 101);
  const section = under("Built-ins");
  const signatures = Object.values(functions).flat();
  assert.equal(section.filter((line) => line && !line.startsWith("name(")).length, signatures.length);
  for (const [name, rows] of Object.entries(functions)) {
    const summary = docsFile.builtins[name]?.summary ?? "";
    assert.ok(summary.length > 0, `missing docs.json summary for builtin ${name}`);
    for (const row of rows) {
      const line = section.find((l) => l.startsWith(`${name}(`) && l.includes(` on ${row.receivers.join(" ")}: ${row.result}`));
      assert.ok(line, `missing built-in line for ${name} on ${row.receivers.join(" ")}`);
      assert.ok(line.includes(` — ${summary}`), `${name}: missing explanation in built-in line: ${line}`);
      for (const p of [...row.args, ...row.options]) assert.ok(line.includes(`${p.name}${p.optional ? "?" : ""}: ${p.type}`), `${name}: missing parameter ${p.name}`);
    }
  }
  // Verify date vs time receiver distinctions (decisions/0037 items 6c, 6d).
  assert.ok(section.some((l) => l.startsWith("dt.year() on date: TInt<16, false> — ")));
  assert.ok(section.some((l) => l.startsWith("dt.year({ tz?: string }) on time: TInt<16, false> — ")));
  assert.ok(section.some((l) => l.startsWith("dt.hour({ tz?: string }) on time: TInt<8, false> — ")));
  assert.ok(!section.some((line) => /^dt\.(hour|minute|second)\(.* on .*date/.test(line)));
  assert.ok(section.some((l) => l.startsWith("plus(length: DurationInput) on date: TDate — ")));
  assert.ok(section.some((l) => l.startsWith("plus(length: DurationInput) on time: TTime — ")));
});

test("§3.2: guide() lists every law and semantic rule verbatim from LAWS.md", () => {
  const parsed = parseLaws(lawsText);
  assert.deepEqual(parsed.problems, []);
  // Split-milestone rows (e.g. `L8/wire`) repeat the base statement and are not distinct entries in rules.json.
  const own = parsed.laws.filter((law) => !law.part);
  assert.equal(own.length, 20 + 27);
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
  assert.equal(Object.keys(codes).length, 53);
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

test("§14: docs.json covers every constructor, verb, terminal, operator, built-in, and helper and detects drift (decision 0100)", () => {
  const docsFile = file<DocsFile>("docs.json");
  const sigs = file<SignaturesFile>("signatures.json");
  const verbs = file<VerbsFile>("verbs.json");
  const fns = file<FunctionsFile>("functions.json");
  assert.deepEqual(docsProblems(docsFile, sigs, verbs, fns), []);

  const missingOp = { ...docsFile, operators: Object.fromEntries(Object.entries(docsFile.operators).filter(([k]) => k !== "wavg")) };
  assert.match(docsProblems(missingOp, sigs, verbs, fns).join("\n"), /docs\.json: missing operators\.wavg/);

  const unknownVerb = { ...docsFile, verbs: { ...docsFile.verbs, bogusVerb: { summary: "Does nothing." } } };
  assert.match(docsProblems(unknownVerb, sigs, verbs, fns).join("\n"), /docs\.json: unknown verbs\.bogusVerb/);

  const badSentence = { ...docsFile, builtins: { ...docsFile.builtins, "dt.year": { summary: "Missing period" } } };
  assert.match(docsProblems(badSentence, sigs, verbs, fns).join("\n"), /docs\.json: builtins\.dt\.year needs a non-empty sentence/);
});

test("§14: guide() dynamically reflects changes to every spec/data/ JSON file", async () => {
  // Copy src/guide.ts and spec/data/ into isolated temp dirs so each dynamic import gets a fresh module graph.
  const scratch = new URL(`.scratch/guide-${process.pid}/`, root);
  const generated = async (edit?: { name: string; from: string; to: string }): Promise<string> => {
    const copy = new URL(`${edit?.name ?? "as-is"}/`, scratch);
    mkdirSync(new URL("src/", copy), { recursive: true });
    cpSync(new URL("src/guide.ts", root), new URL("src/guide.ts", copy));
    cpSync(new URL("src/guide-registry.ts", root), new URL("src/guide-registry.ts", copy));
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
      { name: "types.json", from: '"uuid": ["any", ', to: '"uuid": ["any", "between", ', gone: "uuid, ip, geo: nothing more", there: "uuid: between" },
      { name: "signatures.json", from: `"version": "${(JSON.parse(read("package.json")) as { version: string }).version}"`, to: '"version": "9.9.9"', gone: `chdf v${(JSON.parse(read("package.json")) as { version: string }).version}`, there: "chdf v9.9.9" },
      { name: "docs.json", from: "Weighted average `sum(x * w) / sum(w)` over rows where both value and weight are non-NULL.", to: "Custom weighted mean test.", gone: "Weighted average `sum(x * w) / sum(w)`", there: "Custom weighted mean test." },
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

test("§3.2: guide() includes version, built surface, signatures, explanations, and a runnable Quickstart example (#83)", () => {
  const pkg = JSON.parse(read("package.json")) as { version: string };
  assert.ok(text.includes(`chdf v${pkg.version}`), "guide() prints the installed version");
  assert.ok(text.includes("Built surface:"), "guide() states the built surface");
  assert.ok(text.includes("Call: join(") && text.includes("ewm(") && text.includes("widen()") && text.includes("inRange("), "guide() prints verb and operator signatures");
  assert.ok(text.includes("tableRef(") && text.includes("param.optional(") && text.includes("collect("), "guide() prints constructor and terminal signatures");
  assert.ok(text.includes("createModel:") && text.includes("rollup:") && text.includes("ts.rollingStats:"), "guide() documents folded toolkit helpers");
  assert.ok(text.includes("## Interactive Console") && text.includes("DevTools Console") && text.includes("window.chdf"), "guide() includes Interactive Console tip at the end");
  // Extract the guide's own Quickstart example and compile it against live `chdf` exports.
  const match = /## Quickstart\n```ts\n([\s\S]*?)\n```/.exec(text);
  assert.ok(match?.[1], "guide() contains a Quickstart ts code fence");
  const code = match[1]!;
  const imported = /^import\s*\{([^}]+)\}\s*from\s*"@chdf\/chdf";\n/.exec(code);
  assert.ok(imported?.[1], "Quickstart imports from @chdf/chdf");
  const names = imported[1]!.split(",").map((s) => s.trim()).filter(Boolean);
  const body = `${code.slice(imported[0].length)}\nreturn compiled;`;
  const run = new Function(...names, body) as (...args: unknown[]) => core.CompiledQuery;
  const compiled = run(...names.map((n) => (core as Record<string, unknown>)[n]));
  assert.match(compiled.sql, /SELECT .* FROM `analytics`\.`orders` .* WHERE .* GROUP BY .* ORDER BY .* DESC NULLS LAST LIMIT 10/);
  assert.ok(compiled.params.some((p) => p.name === "sym" && p.value === "AAPL"), "bound param sym=AAPL emitted");
  assert.deepEqual(compiled.unbound.map((p) => [p.name, p.required]), [["minPx", false]], "optional minPx stays unbound with required: false (S26)");
});

test("L10 [fixture]: chdf/guide lookupDoc, searchDocs, functionDocs, help, and custom extra explanations are pure and complete (decision 0100)", () => {
  const all = functionDocs();
  assert.ok(Object.isFrozen(all), "functionDocs() returns a frozen array");
  assert.ok(all.length >= 170, `expected >= 170 documented functions, got ${all.length}`);
  assert.ok(all.every((d) => Object.isFrozen(d) && d.summary.length > 0 && d.signature.length > 0), "every FunctionDoc has summary and signature");

  // Bare and qualified lookups resolve cleanly
  const wavgHits = lookupDoc("wavg");
  assert.equal(wavgHits.length, 1);
  assert.equal(wavgHits[0]!.category, "operator");
  assert.match(wavgHits[0]!.summary, /Weighted average/);

  const filterHits = lookupDoc("Frame.filter");
  assert.ok(filterHits.some((h) => h.name === "filter" && h.category === "verb"));

  const floorHits = lookupDoc("r.ts.dt.floor");
  assert.ok(floorHits.some((h) => h.name === "dt.floor" && h.category === "builtin"));

  const groupHits = lookupDoc("groupBy");
  assert.ok(groupHits.some((h) => h.name === "groupBy().agg()" && h.category === "verb"));

  // Multi-category names return every matching overload
  const countHits = lookupDoc("count");
  assert.ok(countHits.some((h) => h.category === "constructor") && countHits.some((h) => h.category === "operator"));

  // Case-insensitive token search and domain synonym/stem matching (#379)
  const rollingHits = searchDocs("rolling");
  assert.ok(rollingHits.some((h) => h.name === "roll") && rollingHits.some((h) => h.name === "ts.rollingStats"));
  const additivityHits = searchDocs("additivity").map((h) => h.name);
  assert.ok(additivityHits.includes("withRoles") && additivityHits.includes("rollup") && additivityHits.includes("createModel"));
  const nonAdditiveHits = searchDocs("nonAdditive").map((h) => h.name);
  assert.ok(nonAdditiveHits.includes("withRoles") && nonAdditiveHits.includes("rollup") && nonAdditiveHits.includes("createModel"));
  assert.deepEqual(searchDocs("non-additive").map((h) => h.name), nonAdditiveHits);
  assert.ok(searchDocs("uniqueness").some((h) => h.name === "expect"));

  // Formatted help() for known, near-match, unknown, and full guide
  const wavgHelp = help("wavg");
  assert.ok(wavgHelp.includes("wavg (operator)") && wavgHelp.includes("Weighted average") && wavgHelp.includes("Example:"));
  assert.equal(help(), text);
  assert.match(help("rolling"), /Did you mean:/);
  assert.match(help("zzz_nonexistent_xyz"), /No chdf function found/);

  // Optional custom workspace explanations merge cleanly without mutating defaults
  const extra = {
    cleanTicks: {
      summary: "Drop zero-volume and out-of-hours ticks before rolling windows.",
      signature: "frame.pipe(cleanTicks())",
      example: "db.default.stock.pipe(cleanTicks())",
    },
    housing: "Pre-provisioned UK housing semantic model",
  } as const;
  const customGuide = guide({ extra });
  assert.ok(customGuide.includes("## Custom Functions") && customGuide.includes("cleanTicks: Drop zero-volume") && customGuide.includes("housing: Pre-provisioned UK housing semantic model."));
  assert.ok(!guide().includes("cleanTicks"), "default guide() remains pure and unaffected");
  assert.equal(lookupDoc("cleanTicks", extra)[0]?.category, "custom");
  assert.ok(help("cleanTicks", extra).includes("Drop zero-volume") && help("cleanTicks", extra).includes("Example:"));
  assert.ok(searchDocs("out-of-hours", extra).some((d) => d.name === "cleanTicks"));
});

test("§3.2: chdf guide CLI prints full guide, function help, and --search matches", async () => {
  const run = async (argv: readonly string[]): Promise<{ readonly code: number; readonly out: string; readonly err: string }> => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, { stdout: (t) => out.push(t), stderr: (t) => err.push(t) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const one = await run(["guide", "ewm"]);
  assert.equal(one.code, 0);
  assert.equal(one.err, "");
  assert.ok(one.out.includes("ewm (operator)") && one.out.includes("Exponentially weighted moving average"));

  const searched = await run(["guide", "--search", "ratio"]);
  assert.equal(searched.code, 0);
  assert.ok(searched.out.includes("rollup (helper)"));

  const full = await run(["guide"]);
  assert.equal(full.code, 0);
  assert.ok(full.out.startsWith("# chdf guide"));
});

test("§3.2: chdf/guide exports are isolated from core chdf", () => {
  const exports = (JSON.parse(read("package.json")) as { exports: Record<string, { types: string; import: string; default?: string; require?: string }> }).exports;
  assert.deepEqual(exports, {
    ".": { types: "./dist/index.d.ts", import: "./dist/index.js", default: "./dist/index.js" },
    "./sealed": { types: "./dist/sealed.d.ts", import: "./dist/sealed.js", default: "./dist/sealed.js" },
    "./arrow": { types: "./dist/arrow.d.ts", import: "./dist/arrow.js", default: "./dist/arrow.js" },
    "./seal": { types: "./dist/seal.d.ts", import: "./dist/seal.js", default: "./dist/seal.js" },
    "./guide": { types: "./dist/guide.d.ts", import: "./dist/guide.js", default: "./dist/guide.js" },
    "./guide/packs": { types: "./dist/guide/packs.d.ts", import: "./dist/guide/packs.js", default: "./dist/guide/packs.js" },
    "./packs/qf": { types: "./dist/packs/qf.d.ts", import: "./dist/packs/qf.js", default: "./dist/packs/qf.js" },
    "./packs/otel": { types: "./dist/packs/otel.d.ts", import: "./dist/packs/otel.js", default: "./dist/packs/otel.js" },
    "./packs/macro": { types: "./dist/packs/macro.d.ts", import: "./dist/packs/macro.js", default: "./dist/packs/macro.js" },
    "./packs/futures": { types: "./dist/packs/futures.d.ts", import: "./dist/packs/futures.js", default: "./dist/packs/futures.js" },
    "./packs/analytics": { types: "./dist/packs/analytics.d.ts", import: "./dist/packs/analytics.js", default: "./dist/packs/analytics.js" },
    "./packs/genai": { types: "./dist/packs/genai.d.ts", import: "./dist/packs/genai.js", default: "./dist/packs/genai.js" },
    "./packs/ops": { types: "./dist/packs/ops.d.ts", import: "./dist/packs/ops.js", default: "./dist/packs/ops.js" },
    "./ts-plugin": { types: "./dist/ts-plugin.d.ts", import: "./dist/ts-plugin.js", require: "./dist/ts-plugin.cjs" },
    "./chdb": { types: "./dist/chdb.d.ts", import: "./dist/chdb.js", default: "./dist/chdb.js" },
    "./sources": { types: "./dist/sources.d.ts", import: "./dist/sources.js", default: "./dist/sources.js" },
    "./io": { types: "./dist/io.d.ts", import: "./dist/io.js", default: "./dist/io.js" },
    "./mcp": { types: "./dist/mcp.d.ts", import: "./dist/mcp.js", default: "./dist/mcp.js" },
    "./ddl": { types: "./dist/ddl.d.ts", import: "./dist/ddl.js", default: "./dist/ddl.js" },
    "./react": { types: "./dist/react.d.ts", import: "./dist/react.js", default: "./dist/react.js" },
    "./parquet": { types: "./dist/parquet.d.ts", import: "./dist/parquet.js", default: "./dist/parquet.js" },
    "./mosaic": { types: "./dist/mosaic.d.ts", import: "./dist/mosaic.js", default: "./dist/mosaic.js" },
    "./ossie": { types: "./dist/ossie.d.ts", import: "./dist/ossie.js", default: "./dist/ossie.js" },
    "./contracts": { types: "./dist/contracts-odcs.d.ts", import: "./dist/contracts-odcs.js", default: "./dist/contracts-odcs.js" },
    "./audience": { types: "./dist/audience.d.ts", import: "./dist/audience.js", default: "./dist/audience.js" },
    "./lake": { types: "./dist/lake.d.ts", import: "./dist/lake.js", default: "./dist/lake.js" },
    "./receipt": { types: "./dist/receipt.d.ts", import: "./dist/receipt.js", default: "./dist/receipt.js" },
  });
  assert.deepEqual(Object.keys(entry).sort(), ["functionDocs", "guide", "help", "lookupDoc", "searchDocs"]);
  for (const name of ["guide", "functionDocs", "lookupDoc", "searchDocs", "help"]) {
    assert.equal(typeof (entry as Record<string, unknown>)[name], "function");
    assert.ok(!(name in core), `${name} must only be exported from chdf/guide, not core chdf (decisions 0022, 0100)`);
  }
});

test("§14, #393: every ts.* entry in docs.json matches runtime takes() option keys and examples compile without E-TYPE", () => {
  const docsFile = file<DocsFile>("docs.json");
  const tsSrc = read("src/packs/ts.ts");
  const takesByFn = new Map<string, readonly string[]>();
  for (const m of tsSrc.matchAll(/(?:takes|dualFrame)\(\s*"(ts\.\w+)",\s*"(?:1 )?([^"]+)"/g)) {
    takesByFn.set(m[1]!, m[2]!.trim().split(/\s+/));
  }
  assert.equal(takesByFn.size, 6, "expected 6 ts.* option-key definitions");
  for (const [fnName, runtimeKeys] of takesByFn) {
    const entryDoc = docsFile.helpers[fnName];
    assert.ok(entryDoc, `missing docs.json helpers.${fnName}`);
    // Extract option keys from `{ ... }` in signature (splitting on `,` and `|`, stripping `?` and type annotations)
    const brace = /\{([^}]+)\}/.exec(entryDoc.signature);
    assert.ok(brace?.[1], `${fnName} signature must document an options object: ${entryDoc.signature}`);
    const docKeys = brace[1]!
      .split(/[,|]/)
      .map((s) => s.trim().replace(/:.*$/, "").replace(/\?$/, "").trim())
      .filter((k) => /^[A-Za-z_]\w*$/.test(k));
    assert.ok(docKeys.length > 0, `${fnName} signature has no parsed option keys`);
    for (const k of docKeys) {
      assert.ok(runtimeKeys.includes(k), `docs.json helpers.${fnName} documents unknown option "${k}" (runtime takes: ${runtimeKeys.join(", ")})`);
    }
    // Also verify example option keys are accepted at runtime without E-TYPE
    const exMatch = new RegExp(`${fnName.replace(".", "\\.")}\\((\\{[\\s\\S]*?\\})\\)`).exec(entryDoc.example ?? "");
    assert.ok(exMatch?.[1], `${fnName} example must include an options literal: ${entryDoc.example}`);
    const optsObj = new Function(`return (${exMatch[1]!});`)() as Record<string, unknown>;
    const method = fnName.slice(3) as keyof typeof core.ts;
    assert.doesNotThrow(() => (core.ts[method] as (o: unknown) => unknown)(optsObj), `docs.json example for ${fnName} threw at runtime`);
  }
  // Explicitly guard the 4 previously stale fields (#393)
  assert.ok(!docsFile.helpers["ts.ohlcv"]!.signature.includes("volume"), "ts.ohlcv must document size, not volume");
  assert.ok(!docsFile.helpers["ts.returns"]!.summary.includes("log"), "ts.returns must not claim kind: log");
  assert.ok(docsFile.helpers["ts.returns"]!.signature.includes("orderBy"), "ts.returns must document orderBy");
  assert.ok(!docsFile.helpers["ts.vwap"]!.signature.includes("volume") && !docsFile.helpers["ts.vwap"]!.signature.includes("every"), "ts.vwap must document size and window|rows");
  assert.ok(docsFile.helpers["ts.lagFeatures"]!.signature.includes("orderBy") && !/\bon\b/.test(docsFile.helpers["ts.lagFeatures"]!.signature), "ts.lagFeatures must document orderBy, not on");
});

test("§3.2, #393, #422, #423, #424 (decisions 0129, 0138, 0139, 0140): standalone chdf/guide stays lean and @chdf/chdf/guide/packs registers all 7 optional packs", async () => {
  const { setPackDocs } = await import("../src/guide-registry.ts");
  // Standalone chdf/guide without guide/packs has 0 bundled pack entries and renders a 1-line pack pointer.
  setPackDocs(Object.freeze({}));
  assert.equal(functionDocs().filter((d) => d.category === "pack").length, 0);
  const leanGuide = guide();
  assert.ok(leanGuide.includes("@chdf/chdf/guide/packs"), "lean guide() should point to @chdf/chdf/guide/packs");
  assert.ok(leanGuide.includes("@chdf/chdf/packs/{qf,macro,futures,otel,analytics,genai,ops}"));

  // Importing @chdf/chdf/guide/packs auto-registers all 7 packs.
  const [packGuideMod, qfMod, macroMod, futuresMod, otelMod, analyticsMod, genaiMod, opsMod] = await Promise.all([
    import("../src/guide-packs.ts"),
    import("../src/packs/qf.ts"),
    import("../src/packs/macro.ts"),
    import("../src/packs/futures.ts"),
    import("../src/packs/otel.ts"),
    import("../src/packs/analytics.ts"),
    import("../src/packs/genai.ts"),
    import("../src/packs/ops.ts"),
  ]);
  packGuideMod.registerPackDocs();
  try {
    const all = functionDocs();
    const packDocs = all.filter((d) => d.category === "pack");
    const expectedNames = [
      ...Object.keys(qfMod.qf).map((k) => `qf.${k}`),
      ...Object.keys(macroMod.macro).map((k) => `macro.${k}`),
      ...Object.keys(futuresMod.futures).map((k) => `futures.${k}`),
      ...Object.keys(otelMod.otel).map((k) => `otel.${k}`),
      ...Object.keys(analyticsMod.analytics).map((k) => `analytics.${k}`),
      ...Object.keys(genaiMod.genai).map((k) => `genai.${k}`),
      ...Object.keys(opsMod.ops).map((k) => `ops.${k}`),
    ];
    assert.deepEqual(packDocs.map((d) => d.name).sort(), expectedNames.sort(), "every export across all 7 packs must be indexed in pack-docs.json");
    assert.equal(Object.keys(packGuideMod.packDocs).length, expectedNames.length);
    for (const [name, entryDoc] of Object.entries(packGuideMod.packDocs)) {
      assert.ok(typeof entryDoc.example === "string" && entryDoc.example.trim().length > 0, `pack-docs.json ${name} must define a runnable example`);
    }
    assert.ok(help("qf.bsGreeks").includes("qf.bsGreeks({"));
    assert.ok(help("qf.weightedVega").includes("dayCountBasis"));
    assert.ok(help("qf.stressGrid").includes("by?"));
    assert.ok(help("macro.regimeAttribution").includes("minPeriods?"));
    assert.ok(help("otel.apdex").includes("durationUnit?"));

    // Qualified, bare-name, and wildcard lookups
    assert.ok(help("qf.bsGreeks").includes("qf.bsGreeks (pack)") && help("qf.bsGreeks").includes("@chdf/chdf/packs/qf"));
    assert.ok(help("bsGreeks").includes("qf.bsGreeks (pack)"));
    assert.ok(help("macro.vintageAsOf").includes("macro.vintageAsOf (pack)") && help("macro.vintageAsOf").includes("@chdf/chdf/packs/macro"));
    assert.ok(help("futures.crackSpread").includes("futures.crackSpread (pack)") && help("futures.crackSpread").includes("@chdf/chdf/packs/futures"));
    assert.ok(help("otel.redMetrics").includes("otel.redMetrics (pack)") && help("otel.redMetrics").includes("@chdf/chdf/packs/otel"));
    assert.ok(help("analytics.funnel").includes("analytics.funnel (pack)") && help("analytics.funnel").includes("@chdf/chdf/packs/analytics"));
    assert.ok(help("sessionize").includes("analytics.sessionize (pack)"));
    assert.ok(help("genai.costAttribution").includes("genai.costAttribution (pack)") && help("genai.costAttribution").includes("@chdf/chdf/packs/genai"));
    assert.ok(help("tokenUsage").includes("genai.tokenUsage (pack)"));
    assert.ok(help("ops.partHealth").includes("ops.partHealth (pack)") && help("ops.partHealth").includes("@chdf/chdf/packs/ops"));
    assert.ok(help("queryLogSummary").includes("ops.queryLogSummary (pack)"));
    assert.equal(lookupDoc("qf.*").length, Object.keys(qfMod.qf).length);
    assert.equal(lookupDoc("macro.*").length, Object.keys(macroMod.macro).length);
    assert.equal(lookupDoc("futures.*").length, Object.keys(futuresMod.futures).length);
    assert.equal(lookupDoc("otel.*").length, Object.keys(otelMod.otel).length);
    assert.equal(lookupDoc("analytics.*").length, Object.keys(analyticsMod.analytics).length);
    assert.equal(lookupDoc("genai.*").length, Object.keys(genaiMod.genai).length);
    assert.equal(lookupDoc("ops.*").length, Object.keys(opsMod.ops).length);
    // Core operators are not shadowed by pack names, and qualified pack names do not leak core operators
    assert.deepEqual(lookupDoc("diff").map((d) => `${d.category}:${d.name}`), ["operator:diff"]);
    assert.deepEqual(lookupDoc("qf.diff").map((d) => `${d.category}:${d.name}`), ["pack:qf.diff"]);

    // Search queries across all 7 packs
    assert.ok(searchDocs("vintage").some((d) => d.name === "macro.vintageAsOf"));
    assert.ok(searchDocs("crackSpread").some((d) => d.name === "futures.crackSpread"));
    assert.ok(searchDocs("black-scholes").some((d) => d.name === "qf.bsGreeks"));
    assert.ok(searchDocs("redMetrics").some((d) => d.name === "otel.redMetrics"));
    assert.ok(searchDocs("windowFunnel").some((d) => d.name === "analytics.funnel"));
    assert.ok(searchDocs("retention").some((d) => d.name === "analytics.retention"));
    assert.ok(searchDocs("SpanAttributes").some((d) => d.name === "genai.withGenAiAttrs"));
    assert.ok(searchDocs("part-explosion").some((d) => d.name === "ops.partHealth"));

    // guide() lists all 7 optional pack subpath imports when pack docs are registered
    const fullText = guide();
    for (const ns of ["qf", "macro", "futures", "otel", "analytics", "genai", "ops"]) {
      assert.ok(fullText.includes(`@chdf/chdf/packs/${ns}`), `guide() must list @chdf/chdf/packs/${ns}`);
    }
  } finally {
    setPackDocs(Object.freeze({}));
  }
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
  // Verify via esbuild metafile that core bundles only cells.json, error-fixes.json, and advisory-fixes.json, while guide bundles the seven spec/data files.
  assert.deepEqual(size.coreData, ["advisory-fixes.json", "cells.json", "error-fixes.json"]);
  assert.deepEqual(size.entryData, ["docs.json", "errors.json", "functions.json", "rules.json", "signatures.json", "types.json", "verbs.json"]);
  // Core and guide bundles share virtually no code, so combined size is bounded by their sum.
  assert.ok(size.both > size.core && size.both <= size.core + size.entry);
});

test("§3.2, #439 (H4) [fixture]: help() returns unloaded-pack guidance for pack namespaces and docs.json covers Wave B/C/H1-H3 APIs", async () => {
  setPackDocs(Object.freeze({}));

  // 1. Unloaded-pack help() hints for bare namespace, wildcard, and qualified member queries
  for (const [query, ns] of [
    ["analytics", "analytics"],
    ["analytics.*", "analytics"],
    ["analytics.funnel", "analytics"],
    ["qf.bondYtm", "qf"],
    ["genai.costAttribution", "genai"],
    ["ops.partHealth", "ops"],
    ["OTEL.redMetrics", "otel"],
  ] as const) {
    const out = help(query);
    assert.equal(
      out,
      `Optional pack docs for "${ns}.*" are not loaded. Import "@chdf/chdf/guide/packs" to register pack documentation into help() and searchDocs().`,
      `unexpected help(${JSON.stringify(query)}) output: ${out}`,
    );
  }
  // Custom extra docs still win over unloaded-pack hints
  assert.match(help("analytics", { analytics: "Custom workspace analytics helper." }), /Custom workspace analytics helper/);

  // 2. Updated docs.json & signatures.json entries for Wave B/C/H1-H3 APIs
  const docsFile = file<DocsFile>("docs.json");
  const sigs = file<SignaturesFile>("signatures.json");
  assert.match(docsFile.constructors["lit"]!.summary, /lit\(null, type\)/);
  assert.match(docsFile.constructors["t.*"]!.summary, /t\.JSON/);
  assert.match(docsFile.constructors["t.*"]!.summary, /t\.Tuple/);
  assert.match(docsFile.constructors["fn.* / aggFn.*"]!.summary, /aggFn\.<name>\.with\(\.\.\.params\)/);
  assert.match(sigs.constructors["fn.* / aggFn.*"]!, /aggFn\.<name>\.with\(\.\.\.params\)\(\.\.\.args\)/);
  assert.match(docsFile.helpers["summarize"]!.signature, /having\?.*cursor\?.*totals\?.*compare\?/);
  assert.match(docsFile.helpers["validateRequest"]!.summary, /requiredFilters/);
  assert.match(docsFile.helpers["fromRequest"]!.summary, /requiredFilters/);
  for (const name of ["verifyManifest", "bindSealedParams", "createEndpointTransport", "createSealedClient", "createSealedHandler"]) {
    const hits = lookupDoc(name);
    assert.equal(hits.length, 1, `expected docs.json helper entry for ${name}`);
    assert.equal(hits[0]!.category, "helper");
    assert.ok(help(name).includes(`${name} (helper)`));
  }
  assert.match(help("createSealedHandler"), /authorize\(\)/);
  assert.match(help("createSealedHandler"), /maxBodyBytes/);
});

test("L10 [fixture]: (decision 0100, 0181, #568) docs.json removes phantom defineModel, fixes summarize/fromRequest examples, documents missing terminals & helpers, and searchDocs/help hint on unloaded pack namespaces", async () => {
  setPackDocs(Object.freeze({}));
  const docsFile = file<DocsFile>("docs.json");
  const sigs = file<SignaturesFile>("signatures.json");

  // 1. Phantom defineModel removed
  assert.equal("defineModel" in docsFile.helpers, false, "phantom defineModel must not be in docs.json");
  assert.equal(lookupDoc("defineModel").length, 0);

  // 2. Fixed summarize & fromRequest examples
  assert.equal(
    docsFile.helpers["summarize"]!.example,
    'housing.db.default.uk_price_paid.summarize({ by: ["saleYear"], measures: ["sales", "avgPrice"] })',
  );
  assert.equal(
    docsFile.helpers["fromRequest"]!.example,
    'fromRequest(housing, { from: "default.uk_price_paid", by: ["type"], measures: ["sales"] }, policy)',
  );

  // 3. Missing terminals one & maybeOne documented in signatures.json & docs.json
  for (const name of ["one", "maybeOne"] as const) {
    assert.ok(name in sigs.terminals, `signatures.json missing terminal ${name}`);
    assert.ok(name in docsFile.terminals, `docs.json missing terminal ${name}`);
    const hits = lookupDoc(name);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.category, "terminal");
    assert.ok(help(name).includes(`${name} (terminal)`));
  }

  // 4. Missing helpers documented in docs.json
  const addedHelpers = [
    "toMarkdown",
    "toSerializableRows",
    "toJsonSchema",
    "r2",
    "s3Tables",
    "icebergS3",
    "catalogTable",
    "frameFromSource",
    "createChdbTransport",
    "sealedTypesOf",
  ] as const;
  for (const name of addedHelpers) {
    assert.ok(name in docsFile.helpers, `docs.json missing helper ${name}`);
    const hits = lookupDoc(name);
    assert.equal(hits.length, 1, `expected lookupDoc(${name}) hit`);
    assert.equal(hits[0]!.category, "helper");
    assert.ok(help(name).includes(`${name} (helper)`));
  }

  // 5. searchDocs() & help() return unloaded-pack hints when pack docs are not loaded
  for (const [query, ns] of [
    ["qf", "qf"],
    ["qf.bsGreeks", "qf"],
    ["macro", "macro"],
    ["macro.vintageAsOf", "macro"],
    ["futures", "futures"],
    ["futures.crackSpread", "futures"],
    ["otel", "otel"],
    ["otel.redMetrics", "otel"],
    ["analytics.funnel", "analytics"],
    ["genai", "genai"],
    ["genai.tokenUsage", "genai"],
    ["ops.partHealth", "ops"],
    ["qf greeks", "qf"],
  ] as const) {
    const hits = searchDocs(query);
    assert.equal(hits.length, 1, `expected unloaded-pack hint from searchDocs(${JSON.stringify(query)})`);
    assert.equal(hits[0]!.name, `${ns}.*`);
    assert.equal(hits[0]!.category, "pack");
    assert.match(hits[0]!.summary, /@chdf\/chdf\/guide\/packs/);
    assert.match(help(query), /@chdf\/chdf\/guide\/packs/);
  }
  assert.deepEqual(searchDocs("zzz_nonexistent_xyz"), []);

  // When pack docs ARE loaded, searchDocs returns real matches and [] for unknown pack names.
  const packGuideMod = await import("../src/guide-packs.ts");
  packGuideMod.registerPackDocs();
  try {
    assert.ok(searchDocs("qf.bsGreeks").some((d) => d.name === "qf.bsGreeks"));
    assert.deepEqual(searchDocs("qf.zzz_nonexistent_xyz"), []);
  } finally {
    setPackDocs(Object.freeze({}));
  }
});

test("L10 [fixture]: (#598) guide prints valid calls for the six fixed signatures, summarize() default sort order, and wireParams", () => {
  const docsFile = file<DocsFile>("docs.json");
  const builtinSection = under("Built-ins");
  const optionSection = under("Option Shapes");

  // 1. asofJoin example & option shape
  assert.equal(
    docsFile.verbs["asofJoin"]!.example,
    '.asofJoin(quotes, { on: { sym: "ticker" }, time: ["ts", "ts"], tieBreak: "unique", select: ["bid", "ask"] })',
  );
  const asofOptLine = optionSection.find((l) => l.startsWith("asofJoin(right, opts?):"));
  assert.ok(asofOptLine, "missing asofJoin option shape line");
  assert.ok(!asofOptLine.includes('"nearest"'), `asofJoin option line must not advertise "nearest": ${asofOptLine}`);
  assert.ok(asofOptLine.includes('direction?: "backward" | "forward"'), asofOptLine);
  assert.ok(asofOptLine.includes("tieBreak?:") && asofOptLine.includes("on?:") && asofOptLine.includes("select?"), asofOptLine);

  // 2. Positional vs record parameters driven by functions.json `positional` marker
  assert.ok(
    builtinSection.some((l) => l.startsWith('dt.diff(other: Lit<TDate> | RequiredPlaceholder, unit: "d" | "w" | "mo" | "q" | "y") on date:')),
    "dt.diff(date) must show unit positionally",
  );
  assert.ok(
    builtinSection.some((l) => l.startsWith('dt.diff(other: Lit<T> | RequiredPlaceholder, unit: "mo" | "q" | "y", { tz?: string }) on time:')),
    "dt.diff(time) must show unit positionally and tz in options record",
  );
  assert.ok(
    builtinSection.some((l) => l.startsWith("dt.toUnixTimestamp(unit?: UnixTimestampUnit) on ")),
    "dt.toUnixTimestamp must show unit? positionally",
  );
  assert.ok(
    builtinSection.some((l) => l.startsWith("tupleField(field: Name) on tuple:")),
    "tupleField must show field positionally",
  );
  assert.ok(
    builtinSection.some((l) => l.startsWith("dt.parse({ tz?: string, format?: string, type?: TypeSpec<U, boolean> }) on string:")),
    "dt.parse must show tz, format, and type inside a single options record",
  );

  // 3. summarize() default sort order & wireParams helper entry
  const summarizeSummary = docsFile.helpers["summarize"]!.summary;
  assert.match(summarizeSummary, /orderBy.*omitted.*ascending.*NULLS LAST.*by/is);
  assert.ok(text.includes("summarize:") && text.includes("NULLS LAST"), "guide() must document summarize() default sort order");

  const wpHits = lookupDoc("wireParams");
  assert.equal(wpHits.length, 1, "expected exactly one lookupDoc entry for wireParams");
  assert.equal(wpHits[0]!.category, "helper");
  assert.equal(wpHits[0]!.signature, "wireParams(compiled)");
  assert.equal(wpHits[0]!.example, "wireParams(frame.sql())");
  assert.ok(help("wireParams").includes("wireParams (helper)"));
});

test("L10 [fixture]: (#598) every verb and built-in example in docs.json compiles offline against a fixture frame", () => {
  const docsFile = file<DocsFile>("docs.json");
  const { t, tableRef, param } = core;

  const mainCols = {
    id: t.Int64,
    price: t.Float64,
    avgPrice: t.Float64,
    date: t.Date,
    created_at: t.DateTime64(3, "UTC"),
    merged_at: t.Nullable(t.DateTime64(3, "UTC")),
    ts: t.DateTime64(3, "UTC"),
    ts_str: t.String,
    town: t.String,
    type: t.String,
    region: t.String,
    city: t.String,
    postcode1: t.String,
    addr1: t.String,
    addr2: t.String,
    tmp_x: t.Int32,
    pnl_a: t.Float64,
    pnl_b: t.Float64,
    rate_pnl: t.Float64,
    credit_pnl: t.Float64,
    blocked_by: t.Nullable(t.Int32),
    ci: t.Nullable(t.String),
    closes: t.Nullable(t.Int32),
    milestone: t.String,
    status: t.String,
    symbol: t.String,
    sym: t.String,
    active: t.Bool,
    close: t.Float64,
    open: t.Float64,
    high: t.Float64,
    low: t.Float64,
    sales: t.Float64,
    volume: t.Float64,
    title: t.String,
    repo_name: t.String,
    number: t.Int32,
    path: t.String,
    name: t.String,
    nick: t.Nullable(t.String),
    tags_csv: t.String,
    code: t.String,
    url: t.String,
    body: t.String,
    email: t.String,
    tags: t.Array(t.String),
    scores: t.Array(t.Float64),
    matrix: t.Array(t.Array(t.Int32)),
    labels: t.Map(t.String, t.String),
    log_ret: t.Float64,
    variance: t.Float64,
    z: t.Float64,
    delta: t.Float64,
    count: t.Int64,
    a: t.Float64,
    b: t.Float64,
    num: t.Float64,
    den: t.Float64,
    score: t.Float64,
    raw_score: t.String,
    payload: t.JSON,
    pair: t.Tuple(t.Int64, t.String),
    rec: t.Tuple({ price: t.Float64, qty: t.Int64 }),
    fund_id: t.String,
    day: t.Date,
    year: t.Int32,
    quarter: t.Int32,
    repo: t.String,
    ip: t.IPv4,
    uid: t.UUID,
    dec: t.Decimal(18, 4),
  };

  const frame = tableRef("analytics.orders", mainCols);
  const trades = tableRef("analytics.trades", mainCols).withRoles({
    entityKeys: ["symbol"],
    eventTime: "ts",
    uniqueOrder: true,
  });
  const right = tableRef("analytics.right_tbl", { id: t.Int64, name: t.String });
  const dim = tableRef("analytics.dim_tbl", { symbol: t.String, sector: t.String });
  const other = tableRef("analytics.other_tbl", { symbol: t.String, price: t.Float64 });
  const days = tableRef("analytics.days", { day: t.Date });
  const scenarios = tableRef("analytics.scenarios", { start_day: t.Date });
  const activeUsers = tableRef("analytics.active_users", { year: t.Int32, quarter: t.Int32 });
  const exclusions = tableRef("analytics.exclusions", { symbol: t.String });
  const quotes = tableRef("analytics.quotes", { ticker: t.String, ts: t.DateTime64(3, "UTC"), bid: t.Float64, ask: t.Float64 });
  const db = { analytics: { orders: frame, events: frame } };

  // Preconditioned receivers for verbs whose semantics require an existing proof or parameter reference.
  const verbReceivers: Readonly<Record<string, core.AnyFrame>> = {
    bind: frame.filter((r) => r.repo.eq(param("repo", t.String))),
    expect: frame.dedup("id"),
  };

  // Strictly minimal allowlist: only TS-only generic syntax that JS `new Function` cannot parse verbatim.
  const verbTransforms: Readonly<Record<string, { readonly code: string; readonly reason: string }>> = {
    typed: { code: "frame.typed()", reason: "TypeScript-only generic type argument <MySchema> is erased at runtime." },
  };

  const env: Record<string, unknown> = {
    ...core,
    console: { log: () => undefined },
    frame,
    right,
    dim,
    other,
    days,
    scenarios,
    activeUsers,
    exclusions,
    quotes,
    frameA: frame,
    frameB: frame,
    trades,
    events: frame,
    metrics: frame,
    db,
  };
  const envKeys = Object.keys(env);
  const envVals = envKeys.map((k) => env[k]);
  const failures: string[] = [];

  for (const [name, entry] of Object.entries(docsFile.verbs)) {
    const raw = entry.example;
    if (!raw) {
      failures.push(`verb ${name}: missing example`);
      continue;
    }
    const expr = verbTransforms[name]?.code ?? raw;
    const base = verbReceivers[name] ?? frame;
    const body = expr.startsWith(".") ? `return _base${expr}.sql();` : `const _r = (${expr}); return _r && typeof _r.sql === "function" ? _r.sql() : _r;`;
    try {
      const fn = new Function("_base", ...envKeys, body) as (...args: unknown[]) => unknown;
      fn(base, ...envVals);
    } catch (err) {
      failures.push(`verb ${name} (${raw}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const [name, entry] of Object.entries(docsFile.builtins)) {
    const raw = entry.example;
    if (!raw) {
      failures.push(`builtin ${name}: missing example`);
      continue;
    }
    try {
      const fn = new Function(...envKeys, `return frame.select({ _out: (r) => (${raw}) }).sql();`) as (...args: unknown[]) => unknown;
      fn(...envVals);
    } catch (err) {
      failures.push(`builtin ${name} (${raw}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  assert.deepEqual(failures, [], `docs.json examples failed to compile:\n${failures.join("\n")}`);
});

test("§3.2 [fixture]: (decisions 0198, 0230, #599, #704) guide() / lookupDoc() explain synthesized additive roles for count()/sum() and A-ROLLUP-DROPPED on rollup()", () => {
  const sumHits = lookupDoc("summarize");
  const rollHits = lookupDoc("rollup");
  assert.ok(sumHits.length >= 1, "expected lookupDoc('summarize') hit");
  assert.ok(rollHits.length >= 1, "expected lookupDoc('rollup') hit");

  const sumSummary = sumHits.map((h) => h.summary).join(" ");
  const rollSummary = rollHits.map((h) => h.summary).join(" ");
  assert.match(sumSummary, /additive/i);
  assert.match(sumSummary, /count\(\)/);
  assert.match(sumSummary, /sumOrNull\(\)/);
  assert.match(sumSummary, /orderBy/); // preserves #598 sort-order sentence
  assert.match(rollSummary, /A-ROLLUP-DROPPED/);
  assert.match(rollSummary, /additive/i);
  assert.match(rollSummary, /count\(\)/);
});

test("§3.2 [fixture]: (decision 0199, #600) guide() / lookupDoc() explain decimal places and casting for div, mean, and wavg while preserving wavg's first sentence", () => {
  const docsFile = file<DocsFile>("docs.json");
  const divSummary = docsFile.operators.div!.summary;
  const meanSummary = docsFile.operators.mean!.summary;
  const wavgSummary = docsFile.operators.wavg!.summary;

  assert.match(divSummary, /decimal places/i);
  assert.match(divSummary, /dividend/i);
  assert.match(divSummary, /divisor/i);
  assert.match(divSummary, /Float64/);
  assert.match(divSummary, /cast/i);
  assert.match(divSummary, /S13/);

  assert.match(meanSummary, /Decimal/);
  assert.match(meanSummary, /decimal places/i);
  assert.match(meanSummary, /cast/i);
  assert.match(meanSummary, /S13/);

  assert.ok(
    wavgSummary.startsWith("Weighted average `sum(x * w) / sum(w)` over rows where both value and weight are non-NULL."),
    `wavg first sentence changed: ${wavgSummary}`,
  );
  assert.match(wavgSummary, /Decimal/);
  assert.match(wavgSummary, /decimal places/i);
  assert.match(wavgSummary, /cast/i);
  assert.match(wavgSummary, /S13/);

  const codeEntry = file<ErrorsFile>("errors.json").codes["A-DECIMAL-SCALE"];
  assert.ok(codeEntry, "A-DECIMAL-SCALE must exist in errors.json");
  assert.ok(under("Codes").some((l) => l.startsWith("A-DECIMAL-SCALE. ")), "guide() must list A-DECIMAL-SCALE");
});

test("§3.2: (decision 0201, #597) withRoles docs explain measure-role scope and guide() lists A-ROLE-DERIVED", () => {
  const withRolesSummary = lookupDoc("withRoles")[0]?.summary ?? "";
  assert.match(withRolesSummary, /bare column/);
  assert.match(withRolesSummary, /nanToNull/);
  assert.match(withRolesSummary, /cast/);
  assert.match(withRolesSummary, /A-ROLE-DERIVED/);
  assert.match(withRolesSummary, /assign\(\)/);

  const codeEntry = file<ErrorsFile>("errors.json").codes["A-ROLE-DERIVED"];
  assert.ok(codeEntry, "A-ROLE-DERIVED must exist in errors.json");
  assert.ok(under("Codes").some((l) => l.startsWith("A-ROLE-DERIVED. ")), "guide() must list A-ROLE-DERIVED");
});

test("L10 [fixture]: (#622) docs.json fixes head/show/semanticOverlay drift, removes stale subpath names, documents seal/sealed/chdb/toLocal/Table additions, and covers every public subpath export in lookupDoc()", async () => {
  setPackDocs(Object.freeze({}));
  const docsFile = file<DocsFile>("docs.json");
  const rawDocs = read("spec/data/docs.json");

  // 1. Terminal defaults & Table serialization
  assert.match(docsFile.terminals["head"]!.summary, /default 10\b/);
  assert.ok(!docsFile.terminals["head"]!.summary.includes("default 5"), "head must not claim default 5");
  assert.match(docsFile.terminals["show"]!.summary, /default 20\b/);
  assert.match(docsFile.terminals["values"]!.summary, /limit: 100/);
  assert.match(docsFile.terminals["describe"]!.summary, /default `5`/);
  assert.match(docsFile.terminals["scalar"]!.summary, /strict: true/);
  for (const method of ["toSerializableRows", "toJson", "toCsv", "toNdjson"] as const) {
    assert.ok(docsFile.terminals["collect"]!.summary.includes(method), `collect summary should mention Table.${method}()`);
    const hits = lookupDoc(`Table.${method}`);
    assert.equal(hits.length, 1, `lookupDoc("Table.${method}") should resolve`);
    assert.match(hits[0]!.summary, new RegExp(`table\\.${method}\\(\\)`));
  }

  // 2. semanticOverlay() returns TableSemanticsOverlay[] and works with chdf pull --overlay
  assert.match(docsFile.helpers["semanticOverlay"]!.summary, /TableSemanticsOverlay\[\]/);
  assert.match(docsFile.helpers["semanticOverlay"]!.summary, /chdf pull --overlay/);

  // 3. toLocal() documents Tier 2 parity additions
  for (const cap of ["withRoles", "roles", "values", "bind", "advise", "checkCausal", "law.causal"]) {
    assert.ok(docsFile.helpers["toLocal"]!.summary.includes(cap), `toLocal summary missing ${cap}`);
  }

  // 4. Zero stale bare chdf/seal, chdf/sealed, or chdf/chdb paths in docs.json
  assert.doesNotMatch(rawDocs, /(?<!@chdf\/)chdf\/(seal|sealed|chdb|arrow|guide|sources|io)\b/);

  // 5. seal / sealed / chdb docs cover v1.1, Ed25519 publicKey, multi-target seal(), endpointsSignature, cors, cacheableGet, maxResponseBytes, assumeThrowOverflow, and loadTable()
  assert.match(docsFile.helpers["seal"]!.summary, /1\.1/);
  assert.match(docsFile.helpers["seal"]!.summary, /targets/);
  assert.match(docsFile.helpers["seal"]!.summary, /endpointsSignature/);
  assert.match(docsFile.helpers["seal"]!.summary, /endpoints\.sig/);
  assert.match(docsFile.helpers["seal"]!.signature, /targets/);
  assert.match(docsFile.helpers["migrateManifest"]!.summary, /1\.1/);
  assert.match(docsFile.helpers["verifyManifest"]!.summary, /1\.1/);
  assert.match(docsFile.helpers["createEndpointTransport"]!.summary, /publicKey/);
  assert.match(docsFile.helpers["createEndpointTransport"]!.signature, /publicKey/);
  assert.match(docsFile.helpers["createSealedClient"]!.summary, /publicKey/);
  assert.match(docsFile.helpers["createSealedClient"]!.summary, /assumeThrowOverflow/);
  assert.match(docsFile.helpers["createSealedClient"]!.signature, /assumeThrowOverflow/);
  assert.match(docsFile.helpers["createSealedHandler"]!.summary, /cors/);
  assert.match(docsFile.helpers["createSealedHandler"]!.summary, /cacheableGet/);
  assert.match(docsFile.helpers["createSealedHandler"]!.summary, /maxResponseBytes/);
  assert.match(docsFile.helpers["createSealedHandler"]!.summary, /publicKey/);
  assert.match(docsFile.helpers["createSealedHandler"]!.signature, /cors\?.*cacheableGet\?.*maxBodyBytes\?.*maxResponseBytes\?/);
  assert.match(docsFile.helpers["connectLocal"]!.summary, /\.loadTable\(\)/);

  // 6. Every public runtime export across core, sealed, seal, arrow, guide, guide/packs, chdb, sources, and io resolves in lookupDoc()
  const subpaths = [
    ["@chdf/chdf", "../src/index.ts"],
    ["@chdf/chdf/sealed", "../src/sealed.ts"],
    ["@chdf/chdf/seal", "../src/seal.ts"],
    ["@chdf/chdf/arrow", "../src/arrow.ts"],
    ["@chdf/chdf/guide", "../src/guide.ts"],
    ["@chdf/chdf/guide/packs", "../src/guide-packs.ts"],
    ["@chdf/chdf/chdb", "../src/chdb.ts"],
    ["@chdf/chdf/sources", "../src/sources.ts"],
    ["@chdf/chdf/io", "../src/io.ts"],
    ["@chdf/chdf/mcp", "../src/mcp.ts"],
    ["@chdf/chdf/ddl", "../src/ddl.ts"],
    ["@chdf/chdf/react", "../src/react.ts"],
    ["@chdf/chdf/mosaic", "../src/mosaic.ts"],
    ["@chdf/chdf/ossie", "../src/ossie.ts"],
    ["@chdf/chdf/contracts", "../src/contracts-odcs.ts"],
    ["@chdf/chdf/audience", "../src/audience.ts"],
    ["@chdf/chdf/lake", "../src/lake.ts"],
    ["@chdf/chdf/receipt", "../src/receipt.ts"],
  ] as const;
  for (const [label, specPath] of subpaths) {
    const mod = (await import(specPath)) as Record<string, unknown>;
    const missing = Object.keys(mod).filter((name) => lookupDoc(name).length === 0);
    assert.deepEqual(missing, [], `${label} exports missing from lookupDoc(): ${missing.join(", ")}`);
  }

  // Re-reset pack docs (importing ../src/guide-packs.ts registers packs on import)
  setPackDocs(Object.freeze({}));
});

test("L10 [fixture]: (#671, M-35) guide() Option Shapes, pack-docs.json, and docs.json document 0.4.0 optional role-defaulted options and dual-mode pack/ts signatures", () => {
  const docsFile = file<DocsFile>("docs.json");
  const packDocsFile = file<{ packs: Record<string, { summary: string; signature: string; example?: string }> }>("pack-docs.json");
  const optionSection = under("Option Shapes");

  // 1. Updated Option Shapes in src/guide.ts
  const resampleLine = optionSection.find((l) => l.startsWith("resample(every, opts?):"));
  assert.ok(resampleLine, "guide() Option Shapes must document resample(every, opts?)");
  assert.ok(resampleLine.includes("on?,"), resampleLine);
  assert.ok(resampleLine.includes("eventTime"), resampleLine);

  const asofLine = optionSection.find((l) => l.startsWith("asofJoin(right, opts?):"));
  assert.ok(asofLine, "guide() Option Shapes must document asofJoin(right, opts?)");
  assert.ok(asofLine.includes("time?: col | [leftCol, rightCol]"), asofLine);
  assert.ok(asofLine.includes("eventTime"), asofLine);

  const rollLine = optionSection.find((l) => l.startsWith("roll(opts):"));
  assert.ok(rollLine, "guide() Option Shapes must document roll(opts)");
  assert.ok(rollLine.includes("preceding/following"), rollLine);

  const cumLine = optionSection.find((l) => l.startsWith("cum(opts?):"));
  assert.ok(cumLine, "guide() Option Shapes must document cum(opts?)");

  // 2. All 6 ts.* helpers + summarize/rollup in docs.json document dual-mode signatures
  for (const name of ["ts.rollingStats", "ts.ohlcv", "ts.returns", "ts.zscore", "ts.vwap", "ts.lagFeatures"] as const) {
    const sig = docsFile.helpers[name]!.signature;
    assert.ok(sig.startsWith(`${name}(frame, opts) | ${name}({`), `${name} signature must document dual-mode: ${sig}`);
    assert.ok(sig.endsWith("=> FrameFn"), `${name} signature must end with => FrameFn: ${sig}`);
  }
  assert.ok(docsFile.helpers["ts.ohlcv"]!.signature.includes("on?,"), "ts.ohlcv must mark on? as optional (eventTime default)");
  assert.ok(docsFile.helpers["summarize"]!.signature.includes("| summarize(spec) => FrameFn"));
  assert.ok(docsFile.helpers["rollup"]!.signature.includes("| rollup(spec?) => FrameFn"));

  // 3. All 65 single-frame + 7 multi-frame dual-mode transforms in pack-docs.json document both direct and pipe forms
  const dualEntries = Object.entries(packDocsFile.packs).filter(([, entry]) => entry.signature.includes("=> FrameFn"));
  assert.equal(dualEntries.length, 72, `expected 65 single-frame + 7 multi-frame dual-mode entries, got ${dualEntries.length}`);
  for (const [name, entry] of dualEntries) {
    assert.ok(entry.signature.includes(" | ("), `${name} dual-mode signature must include direct | curried forms: ${entry.signature}`);
  }
});

test("L10 [fixture]: (#734, decision 0241) guide(), lookupDoc(), searchDocs(), and help() cover after verb, Wave B-D methods, localConn.seedCatalog(), and disambiguate dt.format vs CompiledQuery.format", () => {
  const docsFile = file<DocsFile>("docs.json");
  const sigs = file<SignaturesFile>("signatures.json");

  // 1. after verb in verbs.json, signatures.json, docs.json, guide(), lookupDoc(), and help()
  assert.ok("after" in sigs.verbs, "signatures.json must include verbs.after");
  assert.ok("after" in docsFile.verbs, "docs.json must include verbs.after");
  const afterHits = lookupDoc("after");
  assert.equal(afterHits.length, 1);
  assert.equal(afterHits[0]!.category, "verb");
  assert.match(afterHits[0]!.summary, /keyset cursor/i);
  assert.deepEqual(lookupDoc("Frame.after"), afterHits);
  assert.ok(help("after").includes("after (verb)"));
  assert.ok(text.includes("after: same; order kept."));

  // 2. Wave B-D method helpers resolve cleanly by bare and qualified names
  const methodLookups = [
    ["insert", "Connection.insert", /Connection\.insert/],
    ["exec", "Connection.exec", /Connection\.exec/],
    ["tail", "Table.tail", /last `n` rows/i],
    ["toHtml", "Table.toHtml", /HTML table/i],
    ["nextCursor", "Table.nextCursor", /cursor token/i],
    ["withDerivedMeasures", "SemanticModel.withDerivedMeasures", /derived measures/i],
    ["format", "CompiledQuery.format", /CompiledQuery/],
  ] as const;
  for (const [bare, qualified, pattern] of methodLookups) {
    assert.ok(bare in docsFile.helpers, `docs.json missing helpers.${bare}`);
    const bareHits = lookupDoc(bare);
    assert.equal(bareHits.length, 1, `expected 1 lookupDoc(${JSON.stringify(bare)}) hit`);
    assert.equal(bareHits[0]!.category, "helper");
    assert.match(bareHits[0]!.summary, pattern);
    assert.deepEqual(lookupDoc(qualified), bareHits, `qualified lookup ${qualified} must match ${bare}`);
    assert.ok(help(bare).includes(`${bare} (helper)`));
  }
  assert.deepEqual(lookupDoc("LocalFrame.tail"), lookupDoc("tail"));

  // 3. Qualified dt.format resolves exclusively to builtin dt.format (no collision with CompiledQuery.format)
  const dtFmtHits = lookupDoc("dt.format");
  assert.equal(dtFmtHits.length, 1);
  assert.equal(dtFmtHits[0]!.name, "dt.format");
  assert.equal(dtFmtHits[0]!.category, "builtin");
  assert.deepEqual(lookupDoc("r.ts.dt.format"), dtFmtHits);

  // 4. searchDocs() finds Wave B-D docs and localConn.seedCatalog()
  assert.ok(searchDocs("cursor pagination").some((d) => d.name === "after"));
  assert.ok(searchDocs("nextCursor").some((d) => d.name === "nextCursor"));
  assert.ok(searchDocs("derived measures").some((d) => d.name === "withDerivedMeasures"));
  assert.ok(searchDocs("HTML table").some((d) => d.name === "toHtml"));
  assert.match(docsFile.helpers["connectLocal"]!.summary, /\.seedCatalog\(\)/);
  assert.match(docsFile.helpers["seedCatalog"]!.summary, /localConn\.seedCatalog/);
});

test("L10 [fixture]: guide() Subpaths & CLI and Interactive Console sections list all 27 subpaths, all 26 CLI commands, and Playground DevTools helpers", () => {
  const subpathsCli = under("Subpaths & CLI").join("\n");
  for (const token of [
    "@chdf/chdf",
    "@chdf/chdf/sealed",
    "@chdf/chdf/arrow",
    "@chdf/chdf/seal",
    "@chdf/chdf/guide",
    "@chdf/chdf/guide/packs",
    "@chdf/chdf/packs/{qf,macro,futures,otel,analytics,genai,ops}",
    "@chdf/chdf/mcp",
    "@chdf/chdf/ddl",
    "@chdf/chdf/react",
    "@chdf/chdf/mosaic",
    "@chdf/chdf/parquet",
    "@chdf/chdf/lake",
    "@chdf/chdf/ossie",
    "@chdf/chdf/contracts",
    "@chdf/chdf/audience",
    "@chdf/chdf/receipt",
    "@chdf/chdf/chdb",
    "@chdf/chdf/sources",
    "@chdf/chdf/io",
    "@chdf/chdf/ts-plugin",
    "init",
    "eval",
    "pull --module catalog.ts",
    "query",
    "repl",
    "dev",
    "explore",
    "studio",
    "audience",
    "incremental",
    "verify-receipt",
    "mcp",
    "migrate",
    "seed",
    "seal",
    "check",
    "diff",
    "info",
    "describe",
    "head",
    "run",
    "explain",
    "top",
    "audit",
    "doctor",
    "guide",
  ]) {
    assert.ok(subpathsCli.includes(token), `## Subpaths & CLI missing ${token}`);
  }

  const consoleSection = under("Interactive Console").join("\n");
  for (const helper of [
    "formatSql",
    "encodeCursor",
    "decodeCursor",
    "fromDdl",
    "fromStandardSchema",
    "defineTable",
    "planMigration",
    "createMcpServer",
    "toLlmTools",
    "createReceipt",
    "verifyReceiptChain",
    "planIncrementalization",
    "emitFelderaSql",
  ]) {
    assert.ok(consoleSection.includes(helper), `## Interactive Console missing ${helper}`);
  }
});
