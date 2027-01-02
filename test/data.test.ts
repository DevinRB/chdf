// Normative spec/data/ tests (spec §14): verifies each JSON table stays in sync
// with spec/spec.md, spec/contracts.ts, and LAWS.md, and that xref detects drift
// using temporary copies rather than mutating repo files.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { ChdfError, t, tableRef } from "../src/index.ts";
import { fixFor } from "../src/errors.ts";
import { BUILTINS } from "../src/expr.ts";
import { type ErrorsFile, type FixesFile, type FunctionsFile, type PackDocsFile, type ReductionsFile, type SubpathsFile, type VerbsFile, errorsProblems, fixesProblems, fixesTable, functionsProblems, functionsTable, opaqueProblems, packDocsProblems, reductionCells, reductionsProblems, subpathsProblems, typeCells, typesProblems, typesTable, verbsProblems } from "../tools/data.ts";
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

test("§14: errors.json matches spec §13 tables and detects drift in either direction", () => {
  assert.deepEqual(errorsProblems(spec, contracts, errors), []);
  assert.equal(Object.keys(errors.codes).length, 53);

  const { "E-NAME": name, ...rest } = errors.codes;
  assert.match(errorsProblems(spec, contracts, { codes: rest }).join("\n"), /no entry for E-NAME/);
  assert.match(errorsProblems(spec, contracts, { codes: { ...errors.codes, "E-NAME": { ...name!, when: "Never" } } }).join("\n"), /E-NAME is raised when "Never", and spec §13 says "Unknown column/);
  assert.match(errorsProblems(spec, contracts, { codes: { ...errors.codes, "E-NAME": { ...name!, fix: "" } } }).join("\n"), /E-NAME needs a fix/);
  assert.match(errorsProblems(spec, contracts, { codes: { ...errors.codes, "E-MADE-UP": name! } }).join("\n"), /E-MADE-UP is not in the tables of spec §13/);
  // Reverse direction: spec changes while errors.json stays unchanged.
  assert.match(errorsProblems(spec.replace("| Query exceeds configured scan or row guard limits (§11.1) |", "| Limits of the guard |"), contracts, errors).join("\n"), /E-BUDGET is raised when "Query exceeds configured scan or row guard limits/);
  const row = "| `E-IR` | Invalid, oversized, or unsupported plan, or a catalog snapshot this version cannot read | Load a supported plan or catalog snapshot: plans must use known nodes only and stay within size limits. |\n";
  assert.ok(spec.includes(row));
  assert.match(errorsProblems(spec.replace(row, ""), contracts, errors).join("\n"), /no row for E-IR, which the contracts list/);
});

test("§14: errors.json fixes match the Fix column of spec §13 (decision 0027)", () => {
  const problems = (text: string, file: ErrorsFile = errors): string => errorsProblems(text, contracts, file).join("\n");
  const withFix = (code: string, fix: string): ErrorsFile => ({ codes: { ...errors.codes, [code]: { ...errors.codes[code]!, fix } } });
  // Every fix must appear verbatim in spec §13 (either alone or prefixed by its code in shared rows).
  for (const [code, entry] of Object.entries(errors.codes)) {
    const written = entry.fix.replaceAll("_", "\\_");
    assert.ok(spec.includes(`| ${written} |`) || spec.includes(`\`${code}\`: ${written}`), `fix for ${code} missing from spec §13`);
  }

  // Drift in errors.json relative to spec §13.
  assert.match(problems(spec, withFix("E-IR", "Load another plan.")), /errors\.json: the fix of E-IR is "Load another plan\.", and spec §13 says "Load a supported plan or catalog snapshot/);
  assert.match(problems(spec, withFix("E-DUPCOL", "Rename one.")), /errors\.json: the fix of E-DUPCOL is "Rename one\.", and spec §13 says "Give each output column a unique name/);
  // Drift in spec §13 relative to errors.json.
  assert.match(problems(spec.replace("| Use one of the values allowed by the column's type. |", "| Use a listed value. |")), /errors\.json: the fix of E-VALUE is "Use one of the values allowed by the column's type\.", and spec §13 says "Use a listed value\."/);
  assert.match(problems(spec.replace("| Compare the sorting-key column directly against a range instead of wrapping it in a function. |", "| Compare the column itself with a range, not a function of it. |")), /the fix of A-KEY-WRAPPED is "Compare the sorting-key column directly.*", and spec §13 says "Compare the column itself/);
  // Markdown backslash escapes in spec cells unescape to match errors.json text.
  assert.ok(spec.includes("leave the \\_chdf\\_ prefix") && errors.codes["E-NAME"]!.fix.includes("leave the _chdf_ prefix"));
  assert.match(problems(spec.replace("the \\_chdf\\_ prefix", "the \\_chdf prefix")), /the fix of E-NAME is .*, and spec §13 says "Use a column present in the frame or a table present in the catalog, and leave the _chdf prefix/);

  // Shared rows must explicitly label each code's fix.
  const combined = spec.replace(
    "| `E-NAME` | Unknown column, table, or database, or a user-provided name using the reserved prefix (§10) | Use a column present in the frame or a table present in the catalog, and leave the \\_chdf\\_ prefix to the compiler. |\n| `E-DUPCOL` | Duplicate output column name | Give each output column a unique name by renaming one or setting a join suffix. |",
    "| `E-NAME`, `E-DUPCOL` | Duplicate | `E-NAME`: Use a column present in the frame or a table present in the catalog, and leave the \\_chdf\\_ prefix to the compiler.<br>`E-DUPCOL`: Give each output column a unique name by renaming one or setting a join suffix. |",
  );
  assert.match(problems(combined.replace("<br>`E-DUPCOL`: Give each output column a unique name by renaming one or setting a join suffix.", "")), /spec §13: no fix for E-DUPCOL/);
  assert.match(problems(combined.replace("<br>`E-DUPCOL`: Give each", "<br>Give each")), /spec §13: in the row of E-NAME, E-DUPCOL, the fix "Give each output column .*" does not name its code/);
  assert.match(problems(combined.replace("<br>`E-DUPCOL`: Give each", "<br>`E-TYPE`: Give each")), /spec §13: the row of E-NAME, E-DUPCOL gives a fix for E-TYPE, which is not a code of the row/);
  assert.match(problems(combined.replace("<br>`E-DUPCOL`: Give each", "<br>`E-NAME`: Give each")), /spec §13: the row of E-NAME, E-DUPCOL gives a fix for E-NAME twice/);
  // Empty Fix cell fails validation.
  assert.match(problems(spec.replace(" | Use the buffers returned by detach(), or run the query again. |", " |")), /errors\.json: the fix of E-DETACHED is "Use the buffers.*", and spec §13 says ""/);
});

test("§14: fixes.json mirrors errors.json fixes without descriptions and detects drift", () => {
  const fixes = file<FixesFile>("fixes.json");
  const generated = fixesTable(errors);
  assert.deepEqual(fixesProblems(fixes, generated), []);
  // Must preserve exact key order and carry only fixes (not `when` prose).
  assert.deepEqual(Object.keys(fixes), Object.keys(errors.codes));
  for (const [code, fix] of Object.entries(fixes)) assert.equal(fix, errors.codes[code]!.fix, code);
  assert.ok(!JSON.stringify(fixes).includes(errors.codes["E-NAME"]!.when), "`when` descriptions belong only in chdf/guide (decision 0022)");

  // Drift in fixes.json relative to errors.json.
  assert.match(fixesProblems({ ...fixes, "E-NAME": "Rename it." }, generated).join("\n"), /fixes\.json: the fix of E-NAME is "Rename it\.", and errors\.json gives "Use a column present in the frame/);
  const { "E-IR": _dropped, ...fewer } = fixes;
  assert.match(fixesProblems(fewer, generated).join("\n"), /the fix of E-IR is missing, and errors\.json gives "/);
  assert.match(fixesProblems({ ...fixes, "E-MADE-UP": "Do something." }, generated).join("\n"), /the fix of E-MADE-UP is "Do something\.", and errors\.json gives no such code/);
  assert.match(fixesProblems(Object.fromEntries(Object.entries(fixes).reverse()), generated).join("\n"), /its codes are not in the order of errors\.json/);
  assert.match(fixesProblems(null, generated).join("\n"), /the fix of E-NAME is missing/);
  // Drift in errors.json relative to fixes.json.
  const edited: ErrorsFile = { codes: { ...errors.codes, "E-NAME": { ...errors.codes["E-NAME"]!, fix: "Use a column present in the frame." } } };
  assert.match(fixesProblems(fixes, fixesTable(edited)).join("\n"), /the fix of E-NAME is "Use a column present in the frame or a table present in the catalog, and leave .*", and errors\.json gives "Use a column present in the frame\."/);
});

test("§14: verbs.json matches spec §5.2 verbs and §8.1 role effects (L12)", () => {
  assert.deepEqual(verbsProblems(spec, verbs), []);
  assert.equal(verbs.verbs.length, 45);
  // L12 requires every verb (including pipe) to declare both clock and measure role effects (decision 0027).
  assert.deepEqual(verbs.verbs.filter((row) => typeof row.clocks !== "string" || typeof row.measures !== "string" || !row.clocks || !row.measures).map((row) => row.name), []);
  const pipe = verbs.verbs.find((row) => row.name === "pipe(fn)")!;
  assert.deepEqual([pipe.clocks, pipe.measures], ["Same as the verbs executed inside `fn`: `pipe(fn)` is equivalent to `fn(frame)`.", "Same."]);
  // Staging column stays null until a spec table defines staging effects.
  assert.deepEqual(verbs.verbs.filter((row) => row.staging !== null), []);

  const edit = (name: string, change: object): VerbsFile => ({ ...verbs, verbs: verbs.verbs.map((row) => (row.name === name ? { ...row, ...change } : row)) });
  assert.match(verbsProblems(spec, edit("distinct", { order: "kept" })).join("\n"), /distinct is \["same","kept",""\], and spec §5\.2 says \["same","none",""\]/);
  assert.match(verbsProblems(spec, edit("union", { measures: "Kept." })).join("\n"), /the roles of union are .* and spec §8.1 says/);
  assert.match(verbsProblems(spec, { ...verbs, verbs: verbs.verbs.slice(1) }).join("\n"), /spec §5.2 lists filter, select/);
  assert.match(verbsProblems(spec, { ...verbs, propagation: verbs.propagation.slice(1) }).join("\n"), /spec §8.1 has FINAL, fn\.\*/);
  assert.match(verbsProblems(spec.replace("| `distinct` | same | none | |", "| `distinct` | same | kept | |"), verbs).join("\n"), /distinct is \["same","none",""\]/);
  // Every verb in §5.2 must have a matching row in §8.1.
  assert.match(verbsProblems(spec.replace("| `resample().agg()` | `eventTime`", "| `resample` | `eventTime`"), verbs).join("\n"), /spec §8\.1 has no row for resample\(\)\.agg\(\), and L12 holds for every verb/);
  const noPipe = verbsProblems(spec.replace(/\| `pipe\(fn\)` \| Same as the verbs .*\n/, ""), verbs).join("\n");
  assert.match(noPipe, /spec §8\.1: no row for pipe\(fn\), which spec §5\.2 lists as a verb/);
  assert.match(verbsProblems(spec, edit("pipe(fn)", { clocks: null, measures: null })).join("\n"), /the roles of pipe\(fn\) are \[null,null\], and spec §8\.1 says \["Same as the verbs executed inside/);
  assert.match(verbsProblems(spec, edit("filter", { staging: "none" })).join("\n"), /filter has a staging effect, and no table of the spec states one yet/);
});

test("§5.3: reductions.json covers all 640 contract cells across all five scopes (616 established, 24 unknown)", () => {
  assert.deepEqual(reductionsProblems(spec, contracts, reductions), []);
  assert.equal(reductionCells(contracts).length, 32 * 4 * 5);
  // Derived by tools/reductions.ts against reference servers (decisions 0041, 0070-0073, 0087, 0150, 0158, 0177, 0193) and verified in test/reductions.test.ts.
  assert.equal(reductions.cells.length, 616);
  assert.equal(reductions.unknown.length, 24);
  // first/last/argMax/argMin/groupUniqArray/any/anyLast/ewm/topK/windowFunnel + distinct -> E-COMBO (decisions 0058, 0158, 0177, 0193);
  // groupArray/groupUniqArray/quantiles/topK on roll.rows/roll.time remain unknown (E-CAPABILITY, #531/#580 follow-up);
  // ranking/value kernels only valid plain under over (decisions 0073, 0150); all others ok.
  const scopes = ["none", "over", "cum", "roll.rows", "roll.time"];
  const combinations = [[], ["where"], ["distinct"], ["where", "distinct"]];
  const refused = [
    ...scopes.flatMap((scope) => ["first", "last", "argMax", "argMin", "groupUniqArray", "any", "anyLast", "ewm", "topK", "windowFunnel"].flatMap((kernel) => [`${kernel} [distinct] ${scope}`, `${kernel} [where, distinct] ${scope}`])),
    ...scopes.flatMap((scope) => ["rowNumber", "rank", "denseRank", "ntile", "percentRank", "cumeDist", "nthValue"].flatMap((kernel) => combinations.filter((c) => scope !== "over" || c.length).map((c) => `${kernel} [${c.join(", ")}] ${scope}`))),
  ];
  assert.deepEqual(reductions.cells.filter((cell) => cell.result !== "ok").map((cell) => `${cell.kernel} [${cell.combinators.join(", ")}] ${cell.scope} ${JSON.stringify(cell.result)}`).sort(), refused.map((cell) => `${cell} {"error":"E-COMBO"}`).sort());

  const [first, ...rest] = reductions.cells;
  const sampleUnknown = { kernel: first!.kernel, combinators: first!.combinators, scope: first!.scope, waits: "#259" };
  assert.match(reductionsProblems(spec, contracts, { ...reductions, cells: rest }).join("\n"), new RegExp(`no cell for ${first!.kernel} \\[\\] ${first!.scope.replace(".", "\\.")}`));
  assert.match(reductionsProblems(spec, contracts, { ...reductions, cells: [first!, ...reductions.cells] }).join("\n"), /appears 2 times/);
  assert.match(reductionsProblems(spec, contracts, { ...reductions, cells: rest, unknown: [{ ...sampleUnknown, kernel: "mode" }] }).join("\n"), /mode \[\] \S+ is not a cell of the contracts/);
  assert.match(reductionsProblems(spec, contracts, { ...reductions, servers: [] }).join("\n"), /no server is named/);
  assert.match(reductionsProblems(spec, contracts, { ...reductions, cells: rest, unknown: [{ ...sampleUnknown, waits: undefined }] }).join("\n"), /does not say what it waits for/);
  // Removing a kernel from §5.3's list fails validation.
  assert.ok(spec.includes("`quantile`, `wavg`, `first`"));
  assert.match(reductionsProblems(spec.replace("`quantile`, `wavg`, `first`", "`quantile`, `first`"), contracts, reductions).join("\n"), /spec §5\.3 lists the kernels/);
  // Verify the five scopes (with roll split into roll.time and roll.rows; decision 0027).
  assert.deepEqual([...new Set([...reductions.cells, ...reductions.unknown].map((cell) => cell.scope))].sort(), ["cum", "none", "over", "roll.rows", "roll.time"]);
  assert.match(reductionsProblems(spec.replace("`roll.time` and `roll.rows`", "`roll`"), contracts, reductions).join("\n"), /spec §5\.3 lists the scopes none, roll, cum, over, and the contracts none, roll\.time, roll\.rows, cum, over/);
});

test("§6.1: types.json matches contract-generated operator/promotion tables (S13, S14)", () => {
  const generated = generatedTypes;
  const types = file<typeof generated>("types.json");
  assert.deepEqual(typesProblems(types, generated), []);
  // Spot-check key numeric promotion and operator rules.
  assert.equal(types.binary["add"]!["int8"]!["uint16"], "int32");
  assert.equal(types.binary["add"]!["int8"]!["uint64"], "invalid", "S14: mixed signed/unsigned >= 64-bit is invalid");
  assert.equal(types.binary["div"]!["int64"]!["int64"], "float", "S14: true division returns float");
  assert.equal(types.binary["div"]!["decimal"]!["int8"], "decimal", "S13");
  assert.equal(types.unary["sum"]!["uint8"], "uint64");
  assert.ok(types.operators.row["string"]!.includes("str") && !types.operators.row["string"]!.includes("add"));

  const edited = structuredClone(types) as { binary: Record<string, Record<string, Record<string, string>>> };
  edited.binary["add"]!["int8"]!["uint16"] = "int16";
  assert.match(typesProblems(edited, generated).join("\n"), /binary\.add\.int8\.uint16 is "int16", and the contracts give "int32"/);

  // Verify spec §6.1 opaque-column operator list matches contracts (decision 0027).
  assert.deepEqual(opaqueProblems(spec, generated), []);
  assert.match(opaqueProblems(spec.replace("`notNull`, `fillNull`", "`fillNull`"), generated).join("\n"), /spec §6\.1 gives an opaque column the operators any, anyLast, argMax, argMin, as, asc, cast, coalesce, count, desc, eq, eqNullSafe, fillNull, first, groupArray, groupUniqArray, isIn, isNull, jsonHas, jsonKeys, jsonPath, lag, last, lead, mapValues, ne, notIn, nullIf, nunique, shift, topK, tryCast, and the contracts any, anyLast, argMax, argMin, as, asc, cast, coalesce, count, desc, eq, eqNullSafe, fillNull, first, groupArray, groupUniqArray, isIn, isNull, jsonHas, jsonKeys, jsonPath, lag, last, lead, mapValues, ne, notIn, notNull, nullIf, nunique, shift, topK, tryCast/);
  assert.match(opaqueProblems(spec.replace(/ Its client-side operators are those every type has:.*/, " It has no client-side operators."), generated).join("\n"), /gives an opaque column the operators \(none\), and the contracts any, anyLast, argMax, argMin, as, asc, cast/);
});

test("§6.1: types.json cites a verified server run covering all cells and fails if table grows", () => {
  const generated = generatedTypes;
  const types = file<typeof generated>("types.json");
  const cited = types.established!;
  assert.equal(typeCells(generated), 4 * 14 * 14 + 14 * 14);
  assert.equal(cited.cells, typeCells(generated));
  assert.match(cited.server, /^ClickHouse \d+\.\d+/);
  assert.equal(generated.established, undefined, "generated table omits server metadata until verified by a run");

  const { established: _, ...uncited } = types;
  assert.match(typesProblems(uncited, generated).join("\n"), /no run on a server is cited/);
  assert.match(typesProblems({ ...types, established: { ...cited, server: "" } }, generated).join("\n"), /no run on a server is cited/);
  assert.match(typesProblems({ ...types, established: { ...cited, agree: cited.agree + 1 } }, generated).join("\n"), /does not account for its cells/);
  // Adding a new cell invalidates the prior run citation until re-verified.
  const grown = structuredClone(generated) as { unary: Record<string, Record<string, string>> };
  grown.unary["cbrt"] = { float: "float" };
  assert.match(typesProblems({ ...grown, established: cited }, grown as typeof generated).join("\n"), /the run it cites covered 980 cells, and the contracts give 981/);
});

test("§5.1: functions.json matches contracts and runtime BUILTINS table (decisions/0037)", () => {
  const generated = functionsTable(contracts, generatedTypes);
  const functions = file<FunctionsFile>("functions.json");
  assert.deepEqual(functionsProblems(functions, generated), []);
  assert.deepEqual(Object.keys(functions.functions), Object.keys(BUILTINS), "functions.json keys must match BUILTINS in order");
  // Verify runtime BUILTINS arg optionality and options match every signature in functions.json.
  for (const [name, rows] of Object.entries(functions.functions)) {
    const { args, options } = BUILTINS[name as keyof typeof BUILTINS] as { args: readonly string[]; options: readonly string[] };
    for (const row of rows) {
      assert.deepEqual(args.map((token) => token.endsWith("?")), row.args.map((p) => p.optional === true), `${name} on ${row.receivers}: argument optionality`);
      for (const p of row.options) assert.ok(options.some((o) => o.replace("!", "") === p.name), `${name} on ${row.receivers}: option ${p.name}`);
      assert.deepEqual(options.filter((o) => o.endsWith("!")).map((o) => o.slice(0, -1)), row.options.filter((p) => !p.optional).map((p) => p.name), `${name} on ${row.receivers}: required options`);
    }
    assert.deepEqual(options.map((o) => o.replace("!", "")).sort(), [...new Set(rows.flatMap((row) => row.options.map((p) => p.name)))].sort(), `${name}: all options`);
  }
  // Spot-check Date vs DateTime differences (decisions/0037 items 6c, 6d).
  const on = (name: string, receiver: string) => functions.functions[name]!.find((row) => row.receivers.includes(receiver));
  assert.equal(on("plus", "date")!.result, "TDate", "plus() on Date returns TDate");
  assert.equal(on("plus", "time")!.result, "TTime");
  assert.deepEqual(on("dt.year", "date")!.options, [], "dt.year() on Date takes no tz option");
  assert.deepEqual(on("dt.year", "time")!.options.map((p) => p.name), ["tz"]);
  for (const part of ["dt.hour", "dt.minute", "dt.second"]) assert.deepEqual(functions.functions[part]!.map((row) => row.receivers), [["time"]], `${part} applies to time only, not date`);
  assert.equal(functions.functions["arr.at"]![0]!.nullable, "receiver");
  assert.equal(functions.functions["arr.min"]![0]!.nullable, "always");
  // Drift in either direction fails validation.
  const edited = structuredClone(functions) as unknown as { functions: Record<string, { result: string }[]> };
  edited.functions["str.len"]![0]!.result = "TInt<32, false>";
  assert.match(functionsProblems(edited, generated).join("\n"), /functions\.json: str\.len is .*"TInt<32, false>".*, and the contracts give .*"TInt<64, false>"/);
  assert.throws(() => functionsTable(contracts.replace('| "keys"', '| "keys"\n  | "str.reverse"'), generatedTypes), /the built-in str\.reverse is offered by no type of the lattice/);
  assert.throws(() => functionsTable(contracts.replace('  | "str.like"\n', ""), generatedTypes), /str\.like is offered and is not in Builtin/);
});

test("§14: xref gate fails when spec tables and spec/data/ JSON files disagree", async () => {
  // Stage isolated copies under .scratch/ so subprocesses resolve repo-local TypeScript.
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
    for (const path of [
      "spec",
      "src",
      "tools",
      "docs",
      "decisions",
      "demo",
      "examples",
      "dogfood",
      "editors",
      "fixtures",
      ".github",
      "LAWS.md",
      "package.json",
      "README.md",
      "CHANGELOG.md",
      "AGENTS.md",
      "BUDGETS.md",
      "CONTRIBUTING.md",
      "CODE_OF_CONDUCT.md",
      "GOVERNANCE.md",
      "SECURITY.md",
      "LICENSE",
      "NOTICE",
    ]) {
      cpSync(new URL(path, root), new URL(path, copy), { recursive: true });
      cpSync(new URL(path, root), new URL(path, bad), { recursive: true });
    }
    const stale = "Give each output column a unique name by renaming one or setting a join suffix.";
    const document = new URL("spec/spec.md", bad);
    const documentWas = readFileSync(document, "utf8");
    assert.ok(documentWas.includes(`| ${stale} |`));
    writeFileSync(document, documentWas.replace(`| ${stale} |`, "| Rename one. |"));

    // Run both CLI checks concurrently: exit 0 on unmodified copy, exit 1 + diagnostics on edited copy.
    const [okCli, respecified] = await Promise.all([xref(copy), xref(bad)]);
    assert.equal(okCli.status, 0, "unmodified copy passes xref");
    assert.equal(respecified.status, 1);
    assert.match(respecified.output, /errors\.json: the fix of E-DUPCOL is "Give each output column a unique name.*", and spec §13 says "Rename one\."/);
    assert.match(respecified.output, /xref: 1 problem\(s\)/);

    const path = new URL("spec/data/verbs.json", copy);
    const verbsWas = readFileSync(path, "utf8");
    writeFileSync(path, verbsWas.replace('"order": "total if keys are unique"', '"order": "total"'));
    const failed = xrefProblems(copy);
    assert.equal(failed.length, 1);
    assert.match(failed.join("\n"), /verbs\.json: sortBy is \["same","total","S2\.[^"]*"\], and spec §5\.2 says \["same","total if keys are unique","S2\.[^"]*"\]/);
    writeFileSync(path, verbsWas);

    // Editing either fixes.json or errors.json triggers xref failures.
    const fixes = new URL("spec/data/fixes.json", copy);
    const source = new URL("spec/data/errors.json", copy);
    const [fixesWas, sourceWas] = [readFileSync(fixes, "utf8"), readFileSync(source, "utf8")];
    assert.ok(fixesWas.includes(stale) && sourceWas.includes(stale));
    writeFileSync(fixes, fixesWas.replace(stale, "Rename one."));
    const sliced = xrefProblems(copy);
    assert.equal(sliced.length, 1);
    assert.match(sliced.join("\n"), /fixes\.json: the fix of E-DUPCOL is "Rename one\.", and errors\.json gives "Give each output column a unique name/);
    writeFileSync(fixes, fixesWas);
    writeFileSync(source, sourceWas.replace(stale, "Rename one."));
    const moved = xrefProblems(copy);
    assert.equal(moved.length, 3);
    assert.match(moved.join("\n"), /fixes\.json: the fix of E-DUPCOL is "Give each output column a unique name.*", and errors\.json gives "Rename one\."/);
    assert.match(moved.join("\n"), /error-fixes\.json: the fix of E-DUPCOL is "Give each output column a unique name.*", and errors\.json gives "Rename one\."/);
    // Also disagrees with spec §13's Fix column (decision 0027).
    assert.match(moved.join("\n"), /errors\.json: the fix of E-DUPCOL is "Rename one\.", and spec §13 says "Give each output column a unique name/);
    writeFileSync(source, sourceWas);

    // Contract-member count drift, notYet()/limitations drift, and broken markdown links trigger xref failures.
    const readmeUrl = new URL("README.md", copy);
    const readmeWas = readFileSync(readmeUrl, "utf8");
    writeFileSync(readmeUrl, readmeWas.replace(/All \d+ \/ \d+ contract members/, "All 351 / 351 contract members"));
    assert.match(xrefProblems(copy).join("\n"), /README\.md:\d+: contract member count is 351 \/ 351, and dogfood\/golden\/surface\.txt has \d+/);
    writeFileSync(readmeUrl, `${readmeWas}\n[broken](decisions/does-not-exist.md)\n`);
    assert.match(xrefProblems(copy).join("\n"), /README\.md:\d+: broken markdown link "decisions\/does-not-exist\.md"/);
    writeFileSync(readmeUrl, readmeWas);

    const readmeCodeOnly = `${readmeWas}\n\`[ignored](missing-in-code.md)\`\n`;
    writeFileSync(readmeUrl, readmeCodeOnly);
    assert.deepEqual(xrefProblems(copy), [], "code spans in markdown do not trigger broken link failures");
    writeFileSync(readmeUrl, readmeWas);

    const agentsUrl = new URL("AGENTS.md", copy);
    const agentsWas = readFileSync(agentsUrl, "utf8");
    writeFileSync(agentsUrl, agentsWas.replace(/All `\d+ \/ \d+` contract members/, "All `351 / 351` contract members"));
    assert.match(xrefProblems(copy).join("\n"), /AGENTS\.md:\d+: contract member count is 351 \/ 351/);
    writeFileSync(agentsUrl, agentsWas);

    const budgetsUrl = new URL("BUDGETS.md", copy);
    const budgetsWas = readFileSync(budgetsUrl, "utf8");
    writeFileSync(budgetsUrl, budgetsWas.replace(/All \d+ specified contract members/, "All 351 specified contract members"));
    assert.match(xrefProblems(copy).join("\n"), /BUDGETS\.md:\d+: says "All 351 contract members"/);
    writeFileSync(budgetsUrl, budgetsWas);

    const limUrl = new URL("docs/limitations.md", copy);
    const limWas = readFileSync(limUrl, "utf8");
    writeFileSync(limUrl, limWas.replace("<code>src/io.ts :: fromArrow()</code>", "<code>src/io.ts :: removedCall()</code>"));
    const limOut = xrefProblems(copy).join("\n");
    assert.match(limOut, /docs\/limitations\.md: missing notYet\(\) site "src\/io\.ts :: fromArrow\(\)"/);
    assert.match(limOut, /docs\/limitations\.md: stale notYet\(\) site "src\/io\.ts :: removedCall\(\)"/);
    writeFileSync(limUrl, limWas);

    const ioUrl = new URL("src/io.ts", copy);
    const ioWas = readFileSync(ioUrl, "utf8");
    writeFileSync(ioUrl, `${ioWas}\nexport function _probe(): never { return notYet("undocumentedProbe()"); }\n`);
    assert.match(xrefProblems(copy).join("\n"), /docs\/limitations\.md: missing notYet\(\) site "src\/io\.ts :: undocumentedProbe\(\)"/);
    writeFileSync(ioUrl, ioWas);

    assert.deepEqual(xrefProblems(copy), [], "restored copy passes xref");
  } finally {
    rmSync(copy, { recursive: true, force: true });
    rmSync(bad, { recursive: true, force: true });
  }
});

test("§13: ChdfError defaults to the errors.json fix unless the throw site gives a specific suggestion", () => {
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
    throw new Error("expected ChdfError");
  };
  const general = raised(() => trades.rename({ side: "price" }));
  assert.equal(general.code, "E-DUPCOL");
  assert.equal(general.suggestion, errors.codes["E-DUPCOL"]!.fix);
  assert.ok(general.message.endsWith(` ${general.suggestion}`), "message appends default fix");
  const exact = raised(() => trades.select("prise" as never));
  assert.equal(exact.suggestion, 'Did you mean "price"?');
  assert.ok(!exact.message.includes(errors.codes["E-NAME"]!.fix));
});

test("L17, L20 [fixture]: subpaths.json and pack-docs.json stay 1:1 with package.json, docs/semver.md, src/guide.ts, and src/packs/*.ts", () => {
  const subpaths = file<SubpathsFile>("subpaths.json");
  const packDocs = file<PackDocsFile>("pack-docs.json");
  const pkgText = read("package.json");
  const semverMd = read("docs/semver.md");
  const guideSrc = read("src/guide.ts");

  assert.deepEqual(subpathsProblems(subpaths, pkgText, semverMd, guideSrc), []);
  assert.deepEqual(packDocsProblems(packDocs, subpaths, read), []);

  // Drift: missing export in subpaths.json
  const dropped = { ...subpaths, subpaths: subpaths.subpaths.slice(1) };
  assert.match(subpathsProblems(dropped, pkgText, semverMd, guideSrc).join("\n"), /package\.json: export \. is missing from spec\/data\/subpaths\.json/);

  // Drift: stability tier mismatch in docs/semver.md
  const flipped = {
    ...subpaths,
    subpaths: subpaths.subpaths.map((sp) => (sp.subpath === "./io" ? { ...sp, tier: "experimental" as const } : sp)),
  };
  assert.match(subpathsProblems(flipped, pkgText, semverMd, guideSrc).join("\n"), /docs\/semver\.md: experimental subpath @chdf\/chdf\/io missing from ### Experimental section/);

  // Drift: missing subpath in src/guide.ts
  assert.match(subpathsProblems(subpaths, pkgText, semverMd, guideSrc.replace("@chdf/chdf/receipt, ", "")).join("\n"), /src\/guide\.ts: missing subpath @chdf\/chdf\/receipt/);

  // Drift: missing or extra pack export in pack-docs.json
  const { "qf.sharpe": _removed, ...restPacks } = packDocs.packs;
  assert.match(packDocsProblems({ ...packDocs, packs: restPacks }, subpaths, read).join("\n"), /pack-docs\.json: missing entry for pack export qf\.sharpe/);
  assert.match(
    packDocsProblems({ ...packDocs, packs: { ...packDocs.packs, "qf.nonexistent": { summary: "Fake.", signature: "()", example: "qf.nonexistent()" } } }, subpaths, read).join("\n"),
    /pack-docs\.json: unknown entry qf\.nonexistent not exported by src\/packs\/\*\.ts/,
  );

  // Drift: malformed signature or example in pack-docs.json (#810)
  const withBadEntry = (patch: Partial<{ summary: string; signature: string; example: string }>) =>
    packDocsProblems({
      ...packDocs,
      packs: {
        ...packDocs.packs,
        "qf.sharpe": { ...packDocs.packs["qf.sharpe"]!, ...patch },
      },
    }).join("\n");
  assert.match(withBadEntry({ signature: "sharpe({ returns })" }), /signature must start with "\("/);
  assert.match(withBadEntry({ signature: "({ returns )" }), /signature has unbalanced delimiters/);
  assert.match(withBadEntry({ example: "" }), /needs a non-empty example/);
  assert.match(withBadEntry({ example: "rets.agg(() => ({}))" }), /example must call qf\.sharpe/);
  assert.match(withBadEntry({ example: "qf.sharpe({ returns: )" }), /example has syntax error:/);
});

