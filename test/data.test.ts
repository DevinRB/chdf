// The normative data files (spec §14): each agrees with the table it mirrors,
// and the cross-reference gate fails when one does not. The disagreements here
// are made on copies, never on the files.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { ChdfError, t, tableRef } from "../src/index.ts";
import { fixFor } from "../src/errors.ts";
import { type ErrorsFile, type FixesFile, type ReductionsFile, type VerbsFile, errorsProblems, fixesProblems, fixesTable, reductionCells, reductionsProblems, typeCells, typesProblems, typesTable, verbsProblems } from "../tools/data.ts";

const root = new URL("../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");
const spec = read("spec/spec.md");
const contracts = read("spec/contracts.ts");
const file = <T>(name: string): T => JSON.parse(read(`spec/data/${name}`)) as T;
const errors = file<ErrorsFile>("errors.json");
const verbs = file<VerbsFile>("verbs.json");
const reductions = file<ReductionsFile>("reductions.json");

test("§14: errors.json is the tables of §13, and a change to either side is a disagreement", () => {
  assert.deepEqual(errorsProblems(spec, contracts, errors), []);
  assert.equal(Object.keys(errors.codes).length, 33);

  const { "E-NAME": name, ...rest } = errors.codes;
  assert.match(errorsProblems(spec, contracts, { codes: rest }).join("\n"), /no entry for E-NAME/);
  assert.match(errorsProblems(spec, contracts, { codes: { ...errors.codes, "E-NAME": { ...name!, when: "Never" } } }).join("\n"), /E-NAME is raised when "Never", and spec §13 says "Unknown column/);
  assert.match(errorsProblems(spec, contracts, { codes: { ...errors.codes, "E-NAME": { ...name!, fix: "" } } }).join("\n"), /E-NAME needs a fix/);
  assert.match(errorsProblems(spec, contracts, { codes: { ...errors.codes, "E-MADE-UP": name! } }).join("\n"), /E-MADE-UP is not in the tables of spec §13/);
  // The other direction: the spec moves and the file stays.
  assert.match(errorsProblems(spec.replace("| Guard limits |", "| Limits of the guard |"), contracts, errors).join("\n"), /E-BUDGET is raised when "Guard limits"/);
  assert.match(errorsProblems(spec.replace("| `E-IR` | Invalid, oversized or unsupported plan |\n", ""), contracts, errors).join("\n"), /no row for E-IR, which the contracts list/);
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
  assert.match(fixesProblems(fixes, fixesTable(edited)).join("\n"), /the fix of E-NAME is "Use a column the frame has, and leave .*", and errors\.json gives "Use a column the frame has\."/);
});

test("§14: verbs.json has one row per verb of §5.2 with the role effect of §8.1 (L12), and a change to either side is a disagreement", () => {
  assert.deepEqual(verbsProblems(spec, verbs), []);
  assert.equal(verbs.verbs.length, 22);
  // What L12 iterates over: every verb but the extension point has a role effect.
  assert.deepEqual(verbs.verbs.filter((row) => row.clocks === null || row.measures === null).map((row) => row.name), ["pipe(fn)"]);

  const edit = (name: string, change: object): VerbsFile => ({ ...verbs, verbs: verbs.verbs.map((row) => (row.name === name ? { ...row, ...change } : row)) });
  assert.match(verbsProblems(spec, edit("distinct", { order: "kept" })).join("\n"), /distinct is \["same","kept",""\], and spec §5.2 says \["same","none",""\]/);
  assert.match(verbsProblems(spec, edit("union", { measures: "Kept." })).join("\n"), /the roles of union are .* and spec §8.1 says/);
  assert.match(verbsProblems(spec, { ...verbs, verbs: verbs.verbs.slice(1) }).join("\n"), /spec §5.2 lists filter, select/);
  assert.match(verbsProblems(spec, { ...verbs, propagation: verbs.propagation.slice(1) }).join("\n"), /spec §8.1 has FINAL, fn\.\*/);
  assert.match(verbsProblems(spec.replace("| `distinct` | same | none | |", "| `distinct` | same | kept | |"), verbs).join("\n"), /distinct is \["same","none",""\]/);
});

test("§5.3: reductions.json holds every cell of the contracts once, and none is established yet", () => {
  assert.deepEqual(reductionsProblems(spec, contracts, reductions), []);
  assert.equal(reductionCells(contracts).length, 15 * 4 * 5);
  assert.equal(reductions.unknown.length, 300);
  assert.deepEqual(reductions.cells, [], "a cell is established by a run on the reference servers (issue A9), not by hand");

  const [first, ...rest] = reductions.unknown;
  assert.match(reductionsProblems(spec, contracts, { ...reductions, unknown: rest }).join("\n"), /no cell for count \[\] none/);
  assert.match(reductionsProblems(spec, contracts, { ...reductions, unknown: [first!, ...reductions.unknown] }).join("\n"), /count \[\] none appears 2 times/);
  assert.match(reductionsProblems(spec, contracts, { ...reductions, unknown: [...rest, { ...first!, kernel: "mode" }] }).join("\n"), /mode \[\] none is not a cell of the contracts/);
  assert.match(reductionsProblems(spec, contracts, { ...reductions, cells: [{ ...first!, result: "ok" }], unknown: rest }).join("\n"), /no server is named/);
  assert.match(reductionsProblems(spec.replace("`wavg`, ", ""), contracts, reductions).join("\n"), /spec §5\.3 lists the kernels/);
});

test("§6.1: types.json is what the contracts generate (S13, S14)", () => {
  const generated = typesTable();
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
});

test("§6.1: types.json cites the run on a server that covered every cell, and a table that outgrows the run is a disagreement", () => {
  const generated = typesTable();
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

test("§14: the xref gate fails when a data file and the table it mirrors disagree", () => {
  // A copy of what the gate reads, inside the repository so that it finds the compiler.
  const copy = new URL(`.scratch/xref-${process.pid}/`, root);
  const xref = (): { status: number | null; output: string } => {
    const run = spawnSync(process.execPath, [new URL("tools/xref.ts", copy).pathname], { encoding: "utf8" });
    return { status: run.status, output: run.stdout + run.stderr };
  };
  try {
    mkdirSync(copy, { recursive: true });
    for (const path of ["spec", "tools/xref.ts", "tools/data.ts", "LAWS.md"]) cpSync(new URL(path, root), new URL(path, copy), { recursive: true });
    assert.equal(xref().status, 0, "the copy agrees before it is edited");

    const path = new URL("spec/data/verbs.json", copy);
    writeFileSync(path, readFileSync(path, "utf8").replace('"order": "total if keys are unique"', '"order": "total"'));
    const failed = xref();
    assert.equal(failed.status, 1);
    assert.match(failed.output, /verbs\.json: sortBy is \["same","total","S2"\], and spec §5\.2 says \["same","total if keys are unique","S2"\]/);

    // The slice the core imports, against the file it is generated from: an edit to either fails the gate.
    const fixes = new URL("spec/data/fixes.json", copy);
    const source = new URL("spec/data/errors.json", copy);
    const [fixesWas, sourceWas] = [readFileSync(fixes, "utf8"), readFileSync(source, "utf8")];
    const stale = "Give each output column its own name: rename one, or set the join's suffix.";
    assert.ok(fixesWas.includes(stale) && sourceWas.includes(stale));
    writeFileSync(fixes, fixesWas.replace(stale, "Rename one."));
    const sliced = xref();
    assert.equal(sliced.status, 1);
    assert.match(sliced.output, /fixes\.json: the fix of E-DUPCOL is "Rename one\.", and errors\.json gives "Give each output column its own name/);
    writeFileSync(fixes, fixesWas);
    writeFileSync(source, sourceWas.replace(stale, "Rename one."));
    const moved = xref();
    assert.equal(moved.status, 1);
    assert.match(moved.output, /fixes\.json: the fix of E-DUPCOL is "Give each output column its own name.*", and errors\.json gives "Rename one\."/);
  } finally {
    rmSync(copy, { recursive: true, force: true });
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
