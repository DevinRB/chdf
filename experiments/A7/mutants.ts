// Experiment A7: does the L12 property find a bug in src/roles.ts?
//
// Each mutant is one rule of spec §8.1 made wrong in a copy of the source: a line found and replaced. The copy is run
// through the cases the property draws (test/roles.ts), and a mutant is killed by the first case the oracle refuses.
// A mutant that survives is a rule the property does not hold, or a change that is no bug.
//
//   node experiments/A7/mutants.ts [cases]      writes experiments/A7/results/mutants.json
//
// Nothing in the working tree is changed: the copies are made under the system's temporary directory.

import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../../", import.meta.url).pathname;
const cases = Number(process.argv[2] ?? 3000);

/** A rule made wrong: what it is, the text of src/roles.ts that says it right, and the text that says it wrong. */
const MUTANTS: readonly (readonly [what: string, find: string, replace: string])[] = [
  ["what is about the event time stays when it goes", "    if (!without) continue;\n    drops.push(lost(key, verb, `It is about the ${without}", "    if (without) continue;\n    drops.push(lost(key, verb, `It is about the ${without}"],
  ["uniqueOrder stays when the entity keys go", 'key === "uniqueOrder" && roles.entityKeys && !out.entityKeys ? "entity keys" : undefined', "undefined"],
  ["a measure follows a group key", '    (column, role) => (role === "eventTime" || role === "knownAt" ? `${quote(column)} is not a group key, and no output is its max.` : `${quote(column)} is not a group key.`),\n    "measures",\n  );', '    (column, role) => (role === "eventTime" || role === "knownAt" ? `${quote(column)} is not a group key, and no output is its max.` : `${quote(column)} is not a group key.`),\n  );'],
  ["what is about the event time is kept through its max", "const asKey = bucket === undefined && roles.eventTime !== undefined && kept.has(roles.eventTime);", "const asKey = bucket === undefined;"],
  ["an aggregation keeps appendOnly", "  if (out.appendOnly) {\n    delete out.appendOnly;\n    drops.push(lost(\"appendOnly\", verb, \"A group changes as rows arrive.\"));\n  }", ""],
  ["the min of a clock carries it too", 'm.kind === "agg" && m.kernel === "max" && !m.where', 'm.kind === "agg" && (m.kernel === "max" || m.kernel === "min") && !m.where'],
  ["the max of a clock over some rows carries it", 'm.kind === "agg" && m.kernel === "max" && !m.where', 'm.kind === "agg" && m.kernel === "max"'],
  ["the sum of a snapshot compiles", 'if (measure.kind === "snapshot" && kernel === "sum") fail(', 'if (measure.kind === "snapshot" && kernel === "no") fail('],
  ["the mean of a ratio compiles", "/^(sum|mean|ewm|wavg)$/.test(kernel)", "/^(sum|ewm|wavg)$/.test(kernel)"],
  ["the ewm of a ratio compiles", "/^(sum|mean|ewm|wavg)$/.test(kernel)", "/^(sum|mean|wavg)$/.test(kernel)"],
  ["the wavg of a ratio by its denominator is refused", 'if (kernel === "wavg" && weight?.kind === "col" && weight.name === measure.denominator) return;', ""],
  ["the wavg of a ratio by anything compiles", 'if (kernel === "wavg" && weight?.kind === "col" && weight.name === measure.denominator) return;', 'if (kernel === "wavg") return;'],
  ["two units add", "found.unit !== measure.unit || ", ""],
  ["two currencies add", " || found.currency !== measure.currency", ""],
  ["a snapshot stays one without its entity key among the keys", " && of.entityKey.every((key) => kept.has(key))", ""],
  ["the max of a snapshot is a snapshot", "/^(mean|first|last)$/.test(m.kernel)", "/^(mean|first|last|max)$/.test(m.kernel)"],
  ["the sum of the distinct values of an additive measure is additive", 'm.kernel === "sum" && !m.distinct && arg', 'm.kernel === "sum" && arg'],
  ["the mean of an additive measure is additive", 'const sum = m.kernel === "sum" && !m.distinct && arg', 'const sum = (m.kernel === "sum" || m.kernel === "mean") && !m.distinct && arg'],
  ["a column assigned itself loses its roles", '  return inner.kind === "col" && inner.name === name;', "  return inner.kind === \"col\" && inner.name === name && false;"],
  ["a column assigned another column keeps its roles", '  return inner.kind === "col" && inner.name === name;', '  return inner.kind === "col";'],
  ["select takes the first output that is the column, not the one of its name", "(!kept.has(value.name) || name === value.name)) kept.set(value.name, name);\n  }\n  const { out, inferred, drops } = carry(", "!kept.has(value.name)) kept.set(value.name, name);\n  }\n  const { out, inferred, drops } = carry("],
  ["a new column that is a sum of additive measures has no role", "    const sum = value.kind === \"bin\" ? additive(value, before, leaves) : undefined;", "    const sum = value.kind === \"no\" ? additive(value, before, leaves) : undefined;"],
  ["a column that is a measure again is still reported as dropped", "    if (at >= 0) drops.splice(at, 1);", ""],
  ["a join keeps knownAt with one on each side", 'if (right.roles.knownAt && !none) go("knownAt"', 'if (false) go("knownAt"'],
  ["a semi join drops knownAt with one on each side", 'if (right.roles.knownAt && !none) go("knownAt"', 'if (right.roles.knownAt) go("knownAt"'],
  ["a join that can repeat a row keeps uniqueOrder", 'if (!asof && !none && node.expect !== "1:1" && node.expect !== "m:1") go("uniqueOrder"', 'if (false) go("uniqueOrder"'],
  ["an as-of join drops uniqueOrder", 'if (!asof && !none && node.expect !== "1:1" && node.expect !== "m:1") go("uniqueOrder"', 'if (!none && (asof || (node.expect !== "1:1" && node.expect !== "m:1"))) go("uniqueOrder"'],
  ["a join expecting 1:m keeps uniqueOrder", 'node.expect !== "1:1" && node.expect !== "m:1") go("uniqueOrder"', 'node.expect !== "1:1" && node.expect !== "m:1" && node.expect !== "1:m") go("uniqueOrder"'],
  ["a left join of two append-only sides is append-only", 'const append = !asof && (node.how === "inner" || node.how === "semi")', 'const append = !asof && (node.how === "inner" || node.how === "semi" || node.how === "left")'],
  ["a join is append-only when its left side is", "left.roles.appendOnly === true && right.roles.appendOnly === true", "left.roles.appendOnly === true"],
  ["the right side's columns keep their names", "taken(column) ? column + node.rightSuffix : column", "column"],
  ["a join key takes the right side's role", "      if (list.has(column)) continue;\n      list.set(column, value);\n      if (mine.inferred", "      list.set(column, value);\n      if (mine.inferred"],
  ["the right side's clocks go unreported", 'for (const drop of mine.drops) drops.push(', 'for (const drop of mine.drops) if (drop.role === "measures" || drop.role === "dimensions") drops.push('],
  ["a union keeps uniqueOrder", 'const agree = key !== "uniqueOrder" && rest.every(', "const agree = rest.every("],
  ["a union keeps what its first input has", "rest.every((input) => same(key === \"knownAt\"", "[].every((input: Facts) => same(key === \"knownAt\""],
  ["a fold in one input of a union is forgotten", 'key === "knownAt" && inputs.some((input) => input.roles.knownAt?.collapsed)', 'key === "knownAt" && first.roles.knownAt?.collapsed'],
  ["a union of an inferred and an annotated role is annotated", "      if (inputs.some((input) => input.inferred.has(key))) inferred.add(key);", "      if (first.inferred.has(key)) inferred.add(key);"],
  ["latestBy never folds", "return !known || picked.bounded || known.collapsed ? picked :", "return true ? picked :"],
  ["latestBy folds whatever was filtered", "return !known || picked.bounded || known.collapsed ? picked :", "return !known || known.collapsed ? picked :"],
  ["latestBy keeps appendOnly", 'const picked = without("appendOnly", "The latest row of a key is replaced as rows arrive.");', "const picked: Facts = { ...from, verb };"],
  ["a limit keeps appendOnly", 'return without("appendOnly", "A limit lets a row go as rows arrive.");', "return { ...from, verb };"],
  ["a lower bound holds knownAt to an instant", "/^(LTE?|EQ)$/.test(node.op) ? [node.lhs, node.rhs] : /^GTE?$/.test(node.op) ? [node.rhs, node.lhs] : []", "/^(LTE?|EQ|GTE?)$/.test(node.op) ? [node.lhs, node.rhs] : []"],
  ["a bound written the other way round is not seen", "/^(LTE?|EQ)$/.test(node.op) ? [node.lhs, node.rhs] : /^GTE?$/.test(node.op) ? [node.rhs, node.lhs] : []", "/^(LTE?|EQ)$/.test(node.op) ? [node.lhs, node.rhs] : []"],
  ["a bound that may be left out holds", '(node.kind === "param" && node.optional)) return false;', "false) return false;"],
  ["a bound a row decides holds", 'if (node.kind === "col" || node.kind === "agg"', 'if (node.kind === "agg"'],
  ["a bound under an or holds", '    if (node.op === "AND") todo.push(node.lhs, node.rhs);', '    if (node.op === "AND" || node.op === "OR") todo.push(node.lhs, node.rhs);'],
  ["a bound on another column holds", "bounded.kind === \"col\" && bounded.name === column && fixed(by)", "bounded.kind === \"col\" && fixed(by)"],
  ["withRoles keeps what was declared of the earlier event time", "  if (roles.eventTime !== undefined && before.eventTime !== undefined && roles.eventTime !== before.eventTime) for (const key of TIMED) again(key, \"event time\");", ""],
  ["withRoles keeps uniqueOrder over other entity keys", '  if (roles.entityKeys && before.entityKeys && canonicalText(roles.entityKeys) !== canonicalText(before.entityKeys)) again("uniqueOrder", "entity keys");', ""],
  ["a dimension declared not enabled stays", 'if (key === "dimensions" && (one as Dimension).enabled === false) list.delete(column);\n        else list.set(column, one);', "list.set(column, one);"],
  ["a role declared false stays", "value !== undefined && value !== false && ", "value !== undefined && "],
  ["withRoles replaces the whole list of measures", "      const list = new Map<string, Measure | Dimension>(before[key] ?? []);\n      for (const [column, one] of value", "      const list = new Map<string, Measure | Dimension>();\n      for (const [column, one] of value"],
  ["a declared role keeps the mark of an inferred one", "      (out as Record<string, unknown>)[key] = value;\n      inferred.delete(key);", "      (out as Record<string, unknown>)[key] = value;"],
  ["a list is inferred when one of its columns is", "roles[key]?.every(([column]) => facts.inferred.has(mark(key, column)))", "roles[key]?.some(([column]) => facts.inferred.has(mark(key, column)))"],
  ["a verb is where the one before it was", "  const verb = from.verb + 1;\n  // Nothing in, nothing out", "  const verb = from.verb;\n  // Nothing in, nothing out"],
  ["a verb over a frame with no role does not count", "node.bucket)) return { ...from, verb };", "node.bucket)) return from;"],
  ["a rename leaves the columns a measure names beside its own", "key === \"measures\" ? moved(value as Measure, made.slice(1)) : value", "value"],
  ["the mark of an inferred measure does not follow a rename", "if (from.inferred.has(mark(key, column))) inferred.add(mark(key, made[0]!));", "if (from.inferred.has(mark(key, column))) inferred.add(mark(key, column));"],
  ["a filter forgets that knownAt was held once another filter follows", "bounded: from.bounded || (known !== undefined", "bounded: (known !== undefined"],
  ["drops of earlier verbs are forgotten", "dropped: drops.length ? { before: from.dropped, here: drops } : from.dropped", "dropped: drops.length ? { before: null, here: drops } : from.dropped"],
];

const runner = `
import { rng } from "./test/generate.ts";
import { drawCase, violates } from "./test/roles.ts";
const cases = Number(process.argv[2]);
for (let seed = 1; seed <= cases; seed++) {
  let wrong;
  try {
    wrong = violates(drawCase(rng(seed)));
  } catch (error) {
    wrong = "threw: " + (error instanceof Error ? error.message : String(error));
  }
  if (wrong !== undefined) {
    console.log(JSON.stringify({ seed, wrong: wrong.slice(0, 300) }));
    process.exit(0);
  }
}
console.log(JSON.stringify({ seed: null }));
`;

const source = readFileSync(join(root, "src/roles.ts"), "utf8");
const dir = mkdtempSync(join(tmpdir(), "chdf-a7-"));
for (const part of ["src", "spec", "test", "dogfood", "fixtures", "tools"]) cpSync(join(root, part), join(dir, part), { recursive: true });
symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
writeFileSync(join(dir, "package.json"), readFileSync(join(root, "package.json")));
writeFileSync(join(dir, "runner.ts"), runner);
const run = (): { seed: number | null; wrong?: string } => JSON.parse(execFileSync(process.execPath, ["runner.ts", String(cases)], { cwd: dir, encoding: "utf8" }).trim().split("\n").at(-1)!) as { seed: number | null; wrong?: string };

const results: { what: string; killedAt: number | null; how?: string }[] = [];
try {
  // The source as it is survives every case: what kills a mutant is the mutant.
  const clean = run();
  if (clean.seed !== null) throw new Error(`the source as it is fails at case ${clean.seed}: ${clean.wrong}`);
  for (const [what, find, replace] of MUTANTS) {
    if (source.split(find).length !== 2) throw new Error(`"${what}": its text is in src/roles.ts ${source.split(find).length - 1} times, and a mutant changes one place`);
    writeFileSync(join(dir, "src/roles.ts"), source.replace(find, () => replace));
    let found: { seed: number | null; wrong?: string };
    try {
      found = run();
    } catch (error) {
      // A mutant that does not load at all is found before any case.
      found = { seed: 0, wrong: `does not run: ${String(error).split("\n").find((line) => /Error/.test(line)) ?? "error"}` };
    }
    results.push({ what, killedAt: found.seed, ...(found.wrong ? { how: found.wrong } : {}) });
    console.log(`${found.seed === null ? "SURVIVED" : `case ${String(found.seed).padStart(5)}`}  ${what}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
const survived = results.filter((one) => one.killedAt === null);
writeFileSync(join(root, "experiments/A7/results/mutants.json"), `${JSON.stringify({ cases, mutants: results.length, killed: results.length - survived.length, survived: survived.map((one) => one.what), results }, null, 2)}\n`);
console.log(`${results.length - survived.length} of ${results.length} mutants killed within ${cases} cases`);
