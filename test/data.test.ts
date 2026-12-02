// The normative data files (spec §14): each agrees with the table it mirrors,
// and the cross-reference gate fails when one does not. The disagreements here
// are made on copies, never on the files.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { ChdfError, t, tableRef } from "../src/index.ts";
import { fixFor } from "../src/errors.ts";
import { BUILTINS } from "../src/expr.ts";
import { type ErrorsFile, type FixesFile, type FunctionsFile, type ReductionsFile, type VerbsFile, errorsProblems, fixesProblems, fixesTable, functionsProblems, functionsTable, opaqueProblems, reductionCells, reductionsProblems, typeCells, typesProblems, typesTable, verbsProblems } from "../tools/data.ts";
import { xrefProblems } from "../tools/xref.ts";

const root = new URL("../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");
const spec = read("spec/spec.md");
const contracts = read("spec/contracts.ts");
const file = <T>(name: string): T => JSON.parse(read(`spec/data/${name}`)) as T;
const errors = file<ErrorsFile>("errors.json");
const verbs = file<VerbsFile>("verbs.json");
const reductions = file<ReductionsFile>("reductions.json");
const generatedTypes = typesTable();

test("§14: errors.json is the tables of §13, and a change to either side is a disagreement", () => {
  assert.deepEqual(errorsProblems(spec, contracts, errors), []);
  assert.equal(Object.keys(errors.codes).length, 35);

  const { "E-NAME": name, ...rest } = errors.codes;
  assert.match(errorsProblems(spec, contracts, { codes: rest }).join("\n"), /no entry for E-NAME/);
  assert.match(errorsProblems(spec, contracts, { codes: { ...errors.codes, "E-NAME": { ...name!, when: "Never" } } }).join("\n"), /E-NAME is raised when "Never", and spec §13 says "Unknown column/);
  assert.match(errorsProblems(spec, contracts, { codes: { ...errors.codes, "E-NAME": { ...name!, fix: "" } } }).join("\n"), /E-NAME needs a fix/);
  assert.match(errorsProblems(spec, contracts, { codes: { ...errors.codes, "E-MADE-UP": name! } }).join("\n"), /E-MADE-UP is not in the tables of spec §13/);
  // The other direction: the spec moves and the file stays.
  assert.match(errorsProblems(spec.replace("| Query exceeds configured scan or row guard limits (§11.1) |", "| Limits of the guard |"), contracts, errors).join("\n"), /E-BUDGET is raised when "Query exceeds configured scan or row guard limits/);
  const row = "| `E-IR` | Invalid, oversized or unsupported plan; a catalog snapshot this version cannot read | Load a plan or a catalog snapshot that this version can read: for a plan, known nodes only and within the size limits. |\n";
  assert.ok(spec.includes(row));
  assert.match(errorsProblems(spec.replace(row, ""), contracts, errors).join("\n"), /no row for E-IR, which the contracts list/);
});

test("§14: each code's fix in errors.json is the Fix column of §13, and a change to either side is a disagreement (decision 0027)", () => {
  const problems = (text: string, file: ErrorsFile = errors): string => errorsProblems(text, contracts, file).join("\n");
  const withFix = (code: string, fix: string): ErrorsFile => ({ codes: { ...errors.codes, [code]: { ...errors.codes[code]!, fix } } });
  // Every fix is in the spec word for word: alone in its row, or after its code where codes share a row.
  for (const [code, entry] of Object.entries(errors.codes)) {
    const written = entry.fix.replaceAll("_", "\\_");
    assert.ok(spec.includes(`| ${written} |`) || spec.includes(`\`${code}\`: ${written}`), `the fix of ${code} is not in spec §13`);
  }

  // The file moves and the spec stays.
  assert.match(problems(spec, withFix("E-IR", "Load another plan.")), /errors\.json: the fix of E-IR is "Load another plan\.", and spec §13 says "Load a plan or a catalog snapshot that this version can read/);
  assert.match(problems(spec, withFix("E-DUPCOL", "Rename one.")), /errors\.json: the fix of E-DUPCOL is "Rename one\.", and spec §13 says "Give each output column its own name/);
  // The spec moves and the file stays.
  assert.match(problems(spec.replace("| Use one of the values the column's type lists. |", "| Use a listed value. |")), /errors\.json: the fix of E-VALUE is "Use one of the values the column's type lists\.", and spec §13 says "Use a listed value\."/);
  assert.match(problems(spec.replace("| Compare the key column itself with a range, not a function of it. |", "| Compare the column itself with a range, not a function of it. |")), /the fix of A-KEY-WRAPPED is "Compare the key column itself.*", and spec §13 says "Compare the column itself/);
  // An escape is Markdown's and not the text's: the cell reads as errors.json does.
  assert.ok(spec.includes("leave the \\_chdf\\_ prefix") && errors.codes["E-NAME"]!.fix.includes("leave the _chdf_ prefix"));
  assert.match(problems(spec.replace("the \\_chdf\\_ prefix", "the \\_chdf prefix")), /the fix of E-NAME is .*, and spec §13 says "Use a column the frame has or a table the catalog has, and leave the _chdf prefix/);

  // Codes that share a row each have a fix of their own, under their own name.
  const combined = spec.replace(
    "| `E-NAME` | Unknown column, table or database, or a user-written name with the reserved prefix (§10) | Use a column the frame has or a table the catalog has, and leave the \\_chdf\\_ prefix to the compiler. |\n| `E-DUPCOL` | Duplicate output column name | Give each output column its own name: rename one, or set the join's suffix. |",
    "| `E-NAME`, `E-DUPCOL` | Duplicate | `E-NAME`: Use a column the frame has or a table the catalog has, and leave the \\_chdf\\_ prefix to the compiler.<br>`E-DUPCOL`: Give each output column its own name: rename one, or set the join's suffix. |",
  );
  assert.match(problems(combined.replace("<br>`E-DUPCOL`: Give each output column its own name: rename one, or set the join's suffix.", "")), /spec §13: no fix for E-DUPCOL/);
  assert.match(problems(combined.replace("<br>`E-DUPCOL`: Give each", "<br>Give each")), /spec §13: in the row of E-NAME, E-DUPCOL, the fix "Give each output column .*" does not name its code/);
  assert.match(problems(combined.replace("<br>`E-DUPCOL`: Give each", "<br>`E-TYPE`: Give each")), /spec §13: the row of E-NAME, E-DUPCOL gives a fix for E-TYPE, which is not a code of the row/);
  assert.match(problems(combined.replace("<br>`E-DUPCOL`: Give each", "<br>`E-NAME`: Give each")), /spec §13: the row of E-NAME, E-DUPCOL gives a fix for E-NAME twice/);
  // A row with no Fix cell at all.
  assert.match(problems(spec.replace(" | Use the buffers that detach() returned, or run the query again. |", " |")), /errors\.json: the fix of E-DETACHED is "Use the buffers.*", and spec §13 says ""/);
});

test("§14: fixes.json is each code's fix from errors.json and nothing else, and a change to either side is a disagreement", () => {
  const fixes = file<FixesFile>("fixes.json");
  const generated = fixesTable(errors);
  assert.deepEqual(fixesProblems(fixes, generated), []);
  // Every code, in the order of errors.json, and only text the reviewed file holds.
  assert.deepEqual(Object.keys(fixes), Object.keys(errors.codes));
  for (const [code, fix] of Object.entries(fixes)) assert.equal(fix, errors.codes[code]!.fix, code);
  assert.ok(!JSON.stringify(fixes).includes(errors.codes["E-NAME"]!.when), "when a code is raised is the guide's to carry (decision 0022)");

  // The slice moves and errors.json stays.
  assert.match(fixesProblems({ ...fixes, "E-NAME": "Rename it." }, generated).join("\n"), /fixes\.json: the fix of E-NAME is "Rename it\.", and errors\.json gives "Use a column the frame has/);
  const { "E-IR": _dropped, ...fewer } = fixes;
  assert.match(fixesProblems(fewer, generated).join("\n"), /the fix of E-IR is missing, and errors\.json gives "/);
  assert.match(fixesProblems({ ...fixes, "E-MADE-UP": "Do something." }, generated).join("\n"), /the fix of E-MADE-UP is "Do something\.", and errors\.json gives no such code/);
  assert.match(fixesProblems(Object.fromEntries(Object.entries(fixes).reverse()), generated).join("\n"), /its codes are not in the order of errors\.json/);
  assert.match(fixesProblems(null, generated).join("\n"), /the fix of E-NAME is missing/);
  // The other direction: errors.json moves and the slice stays.
  const edited: ErrorsFile = { codes: { ...errors.codes, "E-NAME": { ...errors.codes["E-NAME"]!, fix: "Use a column the frame has." } } };
  assert.match(fixesProblems(fixes, fixesTable(edited)).join("\n"), /the fix of E-NAME is "Use a column the frame has or a table the catalog has, and leave .*", and errors\.json gives "Use a column the frame has\."/);
});

test("§14: verbs.json has one row per verb of §5.2 with the role effect of §8.1 (L12), and a change to either side is a disagreement", () => {
  assert.deepEqual(verbsProblems(spec, verbs), []);
  assert.equal(verbs.verbs.length, 23);
  // What L12 iterates over: every verb has a role effect, the extension point included (decision 0027).
  assert.deepEqual(verbs.verbs.filter((row) => typeof row.clocks !== "string" || typeof row.measures !== "string" || !row.clocks || !row.measures).map((row) => row.name), []);
  const pipe = verbs.verbs.find((row) => row.name === "pipe(fn)")!;
  assert.deepEqual([pipe.clocks, pipe.measures], ["The effect of the verbs inside `fn`: `pipe(fn)` is `fn(frame)`.", "Same."]);
  // No table of the spec states a staging effect until the staging pass is built.
  assert.deepEqual(verbs.verbs.filter((row) => row.staging !== null), []);

  const edit = (name: string, change: object): VerbsFile => ({ ...verbs, verbs: verbs.verbs.map((row) => (row.name === name ? { ...row, ...change } : row)) });
  assert.match(verbsProblems(spec, edit("distinct", { order: "kept" })).join("\n"), /distinct is \["same","kept",""\], and spec §5.2 says \["same","none",""\]/);
  assert.match(verbsProblems(spec, edit("union", { measures: "Kept." })).join("\n"), /the roles of union are .* and spec §8.1 says/);
  assert.match(verbsProblems(spec, { ...verbs, verbs: verbs.verbs.slice(1) }).join("\n"), /spec §5.2 lists filter, select/);
  assert.match(verbsProblems(spec, { ...verbs, propagation: verbs.propagation.slice(1) }).join("\n"), /spec §8.1 has FINAL, fn\.\*/);
  assert.match(verbsProblems(spec.replace("| `distinct` | same | none | |", "| `distinct` | same | kept | |"), verbs).join("\n"), /distinct is \["same","none",""\]/);
  // A verb is one name in both tables, and each verb of §5.2 has a row in §8.1.
  assert.match(verbsProblems(spec.replace("| `resample().agg()` | `eventTime`", "| `resample` | `eventTime`"), verbs).join("\n"), /spec §8\.1 has no row for resample\(\)\.agg\(\), and L12 holds for every verb/);
  const noPipe = verbsProblems(spec.replace(/\| `pipe\(fn\)` \| The effect .*\n/, ""), verbs).join("\n");
  assert.match(noPipe, /spec §8\.1: no row for pipe\(fn\), which spec §5\.2 lists as a verb/);
  assert.match(verbsProblems(spec, edit("pipe(fn)", { clocks: null, measures: null })).join("\n"), /the roles of pipe\(fn\) are \[null,null\], and spec §8\.1 says \["The effect of the verbs inside/);
  assert.match(verbsProblems(spec, edit("filter", { staging: "none" })).join("\n"), /filter has a staging effect, and no table of the spec states one yet/);
});

test("§5.3: reductions.json holds every cell of the contracts once: all five scopes established with zero unknown", () => {
  assert.deepEqual(reductionsProblems(spec, contracts, reductions), []);
  assert.equal(reductionCells(contracts).length, 18 * 4 * 5);
  // Established by tools/reductions.ts on the reference servers (decisions 0041, 0070-0073, 0087), not by hand: test/reductions.test.ts derives them again.
  assert.equal(reductions.cells.length, 360);
  assert.equal(reductions.unknown.length, 0);
  // Every cell of every scope (none, over, cum, roll.rows, roll.time) is established. A distinct value has no one place in an
  // order: first, last and ewm under distinct are E-COMBO (decision 0058), under a window as without one. A rank is ok alone under
  // over, and E-COMBO everywhere else (decision 0073). Every other cell is ok.
  const scopes = ["none", "over", "cum", "roll.rows", "roll.time"];
  const combinations = [[], ["where"], ["distinct"], ["where", "distinct"]];
  const refused = [
    ...scopes.flatMap((scope) => ["first", "last", "ewm"].flatMap((kernel) => [`${kernel} [distinct] ${scope}`, `${kernel} [where, distinct] ${scope}`])),
    ...scopes.flatMap((scope) => ["rowNumber", "rank", "denseRank"].flatMap((kernel) => combinations.filter((c) => scope !== "over" || c.length).map((c) => `${kernel} [${c.join(", ")}] ${scope}`))),
  ];
  assert.deepEqual(reductions.cells.filter((cell) => cell.result !== "ok").map((cell) => `${cell.kernel} [${cell.combinators.join(", ")}] ${cell.scope} ${JSON.stringify(cell.result)}`).sort(), refused.map((cell) => `${cell} {"error":"E-COMBO"}`).sort());

  const [first, ...rest] = reductions.cells;
  const sampleUnknown = { kernel: first!.kernel, combinators: first!.combinators, scope: first!.scope, waits: "#259" };
  assert.match(reductionsProblems(spec, contracts, { ...reductions, cells: rest }).join("\n"), new RegExp(`no cell for ${first!.kernel} \\[\\] ${first!.scope.replace(".", "\\.")}`));
  assert.match(reductionsProblems(spec, contracts, { ...reductions, cells: [first!, ...reductions.cells] }).join("\n"), /appears 2 times/);
  assert.match(reductionsProblems(spec, contracts, { ...reductions, cells: rest, unknown: [{ ...sampleUnknown, kernel: "mode" }] }).join("\n"), /mode \[\] \S+ is not a cell of the contracts/);
  assert.match(reductionsProblems(spec, contracts, { ...reductions, servers: [] }).join("\n"), /no server is named/);
  assert.match(reductionsProblems(spec, contracts, { ...reductions, cells: rest, unknown: [{ ...sampleUnknown, waits: undefined }] }).join("\n"), /does not say what it waits for/);
  // The kernel is taken out of §5.3's own list, by its neighbours there: the spec names `wavg` in other places too.
  assert.ok(spec.includes("`quantile`, `wavg`, `first`"));
  assert.match(reductionsProblems(spec.replace("`quantile`, `wavg`, `first`", "`quantile`, `first`"), contracts, reductions).join("\n"), /spec §5\.3 lists the kernels/);
  // The scopes are the contracts' five, with `roll` split by its frame (decision 0027).
  assert.deepEqual([...new Set([...reductions.cells, ...reductions.unknown].map((cell) => cell.scope))].sort(), ["cum", "none", "over", "roll.rows", "roll.time"]);
  assert.match(reductionsProblems(spec.replace("`roll.time` and `roll.rows`", "`roll`"), contracts, reductions).join("\n"), /spec §5\.3 lists the scopes none, roll, cum, over, and the contracts none, roll\.time, roll\.rows, cum, over/);
});

test("§6.1: types.json is what the contracts generate (S13, S14)", () => {
  const generated = generatedTypes;
  const types = file<typeof generated>("types.json");
  assert.deepEqual(typesProblems(types, generated), []);
  // Spot checks that the table says what the rules say.
  assert.equal(types.binary["add"]!["int8"]!["uint16"], "int32");
  assert.equal(types.binary["add"]!["int8"]!["uint64"], "invalid", "S14: signed beside unsigned of 64 bits or more");
  assert.equal(types.binary["div"]!["int64"]!["int64"], "float", "S14: true division");
  assert.equal(types.binary["div"]!["decimal"]!["int8"], "decimal", "S13");
  assert.equal(types.unary["sum"]!["uint8"], "uint64");
  assert.ok(types.operators.row["string"]!.includes("str") && !types.operators.row["string"]!.includes("add"));

  const edited = structuredClone(types) as { binary: Record<string, Record<string, Record<string, string>>> };
  edited.binary["add"]!["int8"]!["uint16"] = "int16";
  assert.match(typesProblems(edited, generated).join("\n"), /binary\.add\.int8\.uint16 is "int16", and the contracts give "int32"/);

  // What §6.1 says an opaque column offers is what the contracts give it (decision 0027).
  assert.deepEqual(opaqueProblems(spec, generated), []);
  assert.match(opaqueProblems(spec.replace("`notNull`, `fillNull`", "`fillNull`"), generated).join("\n"), /spec §6\.1 gives an opaque column the operators as, asc, cast, count, desc, eq, fillNull, first, isIn, isNull, last, ne, nunique, shift, and the contracts as, asc, cast, count, desc, eq, fillNull, first, isIn, isNull, last, ne, notNull, nunique, shift/);
  assert.match(opaqueProblems(spec.replace(/ Its client-side operators are those every type has:.*/, " It has no client-side operators."), generated).join("\n"), /gives an opaque column the operators \(none\), and the contracts as, asc, cast/);
});

test("§6.1: types.json cites the run on a server that covered every cell, and a table that outgrows the run is a disagreement", () => {
  const generated = generatedTypes;
  const types = file<typeof generated>("types.json");
  const cited = types.established!;
  assert.equal(typeCells(generated), 4 * 14 * 14 + 8 * 14);
  assert.equal(cited.cells, typeCells(generated));
  assert.match(cited.server, /^ClickHouse \d+\.\d+/);
  assert.equal(generated.established, undefined, "the contracts say nothing of a server: only a run does");

  const { established: _, ...uncited } = types;
  assert.match(typesProblems(uncited, generated).join("\n"), /no run on a server is cited/);
  assert.match(typesProblems({ ...types, established: { ...cited, server: "" } }, generated).join("\n"), /no run on a server is cited/);
  assert.match(typesProblems({ ...types, established: { ...cited, agree: cited.agree + 1 } }, generated).join("\n"), /does not account for its cells/);
  // The contracts gain a cell after the run: the citation no longer covers the table.
  const grown = structuredClone(generated) as { unary: Record<string, Record<string, string>> };
  grown.unary["sqrt"] = { float: "float" };
  assert.match(typesProblems({ ...grown, established: cited }, grown as typeof generated).join("\n"), /the run it cites covered 896 cells, and the contracts give 897/);
});

test("§5.1: functions.json is what the contracts generate, each built-in once, and the library's table of built-ins agrees with it (decisions/0037)", () => {
  const generated = functionsTable(contracts, generatedTypes);
  const functions = file<FunctionsFile>("functions.json");
  assert.deepEqual(functionsProblems(functions, generated), []);
  assert.deepEqual(Object.keys(functions.functions), Object.keys(BUILTINS), "the names of Builtin, in its order, are the library's");
  // What a plan holds in `args` after the receiver, and in `options`, is what the builder's table says of each: the
  // arguments in every signature, and the options of all of them together (a Date's parts take none of a time's zone).
  for (const [name, rows] of Object.entries(functions.functions)) {
    const { args, options } = BUILTINS[name as keyof typeof BUILTINS] as { args: readonly string[]; options: readonly string[] };
    for (const row of rows) {
      assert.deepEqual(args.map((token) => token.endsWith("?")), row.args.map((p) => p.optional === true), `${name} on ${row.receivers}: its arguments`);
      for (const p of row.options) assert.ok(options.some((o) => o.replace("!", "") === p.name), `${name} on ${row.receivers}: the option ${p.name}`);
      assert.deepEqual(options.filter((o) => o.endsWith("!")).map((o) => o.slice(0, -1)), row.options.filter((p) => !p.optional).map((p) => p.name), `${name} on ${row.receivers}: the options it always carries`);
    }
    assert.deepEqual(options.map((o) => o.replace("!", "")).sort(), [...new Set(rows.flatMap((row) => row.options.map((p) => p.name)))].sort(), `${name}: its options`);
  }
  // Spot checks against the rulings: one row per receiver where a Date and a time differ (6c, 6d).
  const on = (name: string, receiver: string) => functions.functions[name]!.find((row) => row.receivers.includes(receiver));
  assert.equal(on("plus", "date")!.result, "TDate", "a Date moved is a Date (row 6d)");
  assert.equal(on("plus", "time")!.result, "TTime");
  assert.deepEqual(on("dt.year", "date")!.options, [], "a Date's parts take no zone (row 6c)");
  assert.deepEqual(on("dt.year", "time")!.options.map((p) => p.name), ["tz"]);
  for (const part of ["dt.hour", "dt.minute", "dt.second"]) assert.deepEqual(functions.functions[part]!.map((row) => row.receivers), [["time"]], `${part}: a Date has no time of day`);
  assert.equal(functions.functions["arr.at"]![0]!.nullable, "always");
  // An edit either way is a disagreement, and a built-in the contracts do not declare among the accessors cannot be generated.
  const edited = structuredClone(functions) as unknown as { functions: Record<string, { result: string }[]> };
  edited.functions["str.len"]![0]!.result = "TInt<32, false>";
  assert.match(functionsProblems(edited, generated).join("\n"), /functions\.json: str\.len is .*"TInt<32, false>".*, and the contracts give .*"TInt<64, false>"/);
  assert.throws(() => functionsTable(contracts.replace('| "keys"', '| "keys"\n  | "str.reverse"'), generatedTypes), /the built-in str\.reverse is offered by no type of the lattice/);
  assert.throws(() => functionsTable(contracts.replace('  | "str.like"\n', ""), generatedTypes), /str\.like is offered and is not in Builtin/);
});

test("§14: the xref gate fails when a data file and the table it mirrors disagree", async () => {
  // Copies of what the gate reads, inside the repository so that they find the compiler.
  const copy = new URL(`.scratch/xref-${process.pid}/`, root);
  const bad = new URL(`.scratch/xref-bad-${process.pid}/`, root);
  const xref = (dir: URL): Promise<{ status: number | null; output: string }> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [new URL("tools/xref.ts", dir).pathname]);
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, output }));
    });
  try {
    mkdirSync(copy, { recursive: true });
    mkdirSync(bad, { recursive: true });
    for (const path of ["spec", "tools/xref.ts", "tools/data.ts", "tools/surface.ts", "LAWS.md", "package.json", "dogfood/golden/surface.txt"]) {
      cpSync(new URL(path, root), new URL(path, copy), { recursive: true });
      cpSync(new URL(path, root), new URL(path, bad), { recursive: true });
    }
    const stale = "Give each output column its own name: rename one, or set the join's suffix.";
    const document = new URL("spec/spec.md", bad);
    const documentWas = readFileSync(document, "utf8");
    assert.ok(documentWas.includes(`| ${stale} |`));
    writeFileSync(document, documentWas.replace(`| ${stale} |`, "| Rename one. |"));

    // Run both real CLI checks concurrently: exit 0 on an agreeing copy, exit 1 + summary on a disagreeing copy.
    const [okCli, respecified] = await Promise.all([xref(copy), xref(bad)]);
    assert.equal(okCli.status, 0, "the copy agrees before it is edited");
    assert.equal(respecified.status, 1);
    assert.match(respecified.output, /errors\.json: the fix of E-DUPCOL is "Give each output column its own name.*", and spec §13 says "Rename one\."/);
    assert.match(respecified.output, /xref: 1 problem\(s\)/);

    const path = new URL("spec/data/verbs.json", copy);
    const verbsWas = readFileSync(path, "utf8");
    writeFileSync(path, verbsWas.replace('"order": "total if keys are unique"', '"order": "total"'));
    const failed = xrefProblems(copy);
    assert.equal(failed.length, 1);
    assert.match(failed.join("\n"), /verbs\.json: sortBy is \["same","total","S2\. A UUID [^"]*"\], and spec §5\.2 says \["same","total if keys are unique","S2\. A UUID [^"]*"\]/);
    writeFileSync(path, verbsWas);

    // The slice the core imports, against the file it is generated from: an edit to either fails the gate.
    const fixes = new URL("spec/data/fixes.json", copy);
    const source = new URL("spec/data/errors.json", copy);
    const [fixesWas, sourceWas] = [readFileSync(fixes, "utf8"), readFileSync(source, "utf8")];
    assert.ok(fixesWas.includes(stale) && sourceWas.includes(stale));
    writeFileSync(fixes, fixesWas.replace(stale, "Rename one."));
    const sliced = xrefProblems(copy);
    assert.equal(sliced.length, 1);
    assert.match(sliced.join("\n"), /fixes\.json: the fix of E-DUPCOL is "Rename one\.", and errors\.json gives "Give each output column its own name/);
    writeFileSync(fixes, fixesWas);
    writeFileSync(source, sourceWas.replace(stale, "Rename one."));
    const moved = xrefProblems(copy);
    assert.equal(moved.length, 2);
    assert.match(moved.join("\n"), /fixes\.json: the fix of E-DUPCOL is "Give each output column its own name.*", and errors\.json gives "Rename one\."/);
    // The same edit is a disagreement with the Fix column of §13, which errors.json transcribes (decision 0027).
    assert.match(moved.join("\n"), /errors\.json: the fix of E-DUPCOL is "Rename one\.", and spec §13 says "Give each output column its own name/);
    writeFileSync(source, sourceWas);
    assert.deepEqual(xrefProblems(copy), [], "the copy agrees again");
  } finally {
    rmSync(copy, { recursive: true, force: true });
    rmSync(bad, { recursive: true, force: true });
  }
});

test("§13: an error suggests its code's fix from errors.json unless the place that raises it says more", () => {
  for (const [code, entry] of Object.entries(errors.codes)) {
    if (code.startsWith("E-")) assert.equal(fixFor(code as ChdfError["code"]), entry.fix);
  }
  const trades = tableRef("market", "trades", { side: t.Enum("BUY", "SELL"), price: t.Float64 });
  const raised = (attempt: () => unknown): ChdfError => {
    try {
      attempt();
    } catch (error) {
      if (error instanceof ChdfError) return error;
    }
    throw new Error("no ChdfError was raised");
  };
  const general = raised(() => trades.rename({ side: "price" }));
  assert.equal(general.code, "E-DUPCOL");
  assert.equal(general.suggestion, errors.codes["E-DUPCOL"]!.fix);
  assert.ok(general.message.endsWith(` ${general.suggestion}`), "the message carries the fix");
  const exact = raised(() => trades.select("prise" as never));
  assert.equal(exact.suggestion, 'Did you mean "price"?');
  assert.ok(!exact.message.includes(errors.codes["E-NAME"]!.fix));
});
